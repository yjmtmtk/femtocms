# femtocms: members and keys (0.4.0) — design

2026-12-11. Base: femtocms 0.3.0 (main, 566e674). To be released as 0.4.0.
The branch `feat/key-name-warnings` (0.3.1 same-name warnings) is superseded by this design and is not merged.

## 1. Why

In 0.3.0 a person exists only as the **name of a key**. A key carries its role and its permissions, and every
"who" in the database (an entry's `created_by` and `updated_by`, a revision's `authored_by` and `replaced_by`) is that name as a string.
That arrangement is already straining:

- Two keys that happen to share a name are treated as one person. 0.3.1 had to add warnings to paper over this,
  and the warnings are the symptom: identity should be defined in one place and be unique.
- A person's rights cannot be changed. Making Hanako an editor means creating a new key and revoking the old one,
  because the rights live on the key, not on her.
- A person cannot be renamed. Ownership and history point at the name string, so a rename cuts every link.
- The five-permission model (`write_drafts`, `edit_others`, `publish`, `edit_published`, `upload_media`, plus
  `--allow` and `--deny`) creates 31 combinations. The MCP tool registration, the MCP instructions, the invite
  text, the OpenAPI wording and the tests all carry that combinatorics, including combinations nobody needs
  (for example "can publish but cannot edit drafts").

femtocms is the owner's own experiment. It is public on GitHub and npm only so that real-world installs and AI use
can be tested. Compatibility does not matter, and the owner prefers a cleaner, simpler design. This release
therefore also removes the leftovers from 0.1.0 and resets the database schema to a single file.

## 2. Owner's decisions (binding)

1. **Members and keys are separate.** A member is a person (or a service such as a website's server), and it has a name and a role.
   A key is only a credential, and it belongs to one member.
2. **Four fixed roles**: `admin`, `editor`, `contributor`, `reader`. There are no per-key permissions and no `--allow`/`--deny`;
   the five-permission model is removed entirely. The roles follow the WordPress ideas, with the differences noted in §4.2.
3. Ownership (`created_by`), `updated_by`, and a revision's `authored_by`/`replaced_by` store the **member id**.
   Renaming a member changes only what is displayed.
4. `invite <name>` creates the member if absent, otherwise adds a key to the existing member. `--replace` revokes that member's other keys.
   The invite text keeps its current content, adapted to roles.
5. Changing a member's role applies to all of their keys at once. Removing a member revokes all of their keys and keeps their records and history.
6. The site never loses its last admin. You cannot remove or demote the last admin, or revoke the last active key of the last admin.
7. The schema is squashed into one file (`0001`). A **schema version** is stored in the database. `dev`, `deploy` and `upgrade`
   check it and, on a mismatch, stop and tell the user how to recover (§4.9). No compatibility code anywhere.
8. The 0.1.0 leftovers go: the `init` command (the only path is `dev` → `deploy`), the cleanup of 0.1.0's wrangler `sites/`
   directory in `destroy`, and the "0.1.0 shape" handling and comments. `upgrade` stays.
9. Version 0.4.0. These stay as they are: no UI and no login, key-based access over MCP, CLI and HTTP, review requests,
   revisions, preview tokens, `guide`, `check` and `--preset`.

## 3. Goals, non-goals, anti-goals

Goals
- An admin manages people, not key strings: add a member with a role, change the role, rename, remove, and give a member one or more keys.
- "Own draft" means "created by this member", whichever of the member's keys was used, before or after a rename.
- Every permission check reads as a role check, and there are four roles to reason about instead of 31 combinations.
- `invite hanako` twice gives Hanako a second key, not a second identity; `invite hanako --replace` rotates her key.
- A site created by 0.3.x, or a local `.femtocms/` from 0.3.x, is detected and refused with exact recovery steps; it is never half-migrated.

Non-goals
- Login, passwords, sessions, or any UI. A member authenticates only with a key.
- Per-collection rights ("can only write news").
- An Author role (publishes only their own entries).
- Key expiry.
- Exporting members or keys. Export stays content only (collections, entries, media metadata), as today.
- A migration path from 0.3.x data in place. The path is export → destroy → deploy → import.

Anti-goals (failure even if it "works")
- A contributor or reader changing what the public site shows, by any path: trash or restore, revision restore, review request, single-collection `PUT`, media.
- Two members with one name, or a key without a member.
- A site left without a working admin.
- `dev`, `deploy` or `upgrade` running a new Worker on an old database without saying so.
- Bringing back any permission flags or per-key overrides "just in case".

## 4. Decisions

### 4.1 Data model (the whole `0001_init.sql`)

The single migration file creates the full schema. Tables not mentioned are unchanged from 0.3.0
(`collections`, `media`, and `settings` keep their columns).

```sql
CREATE TABLE members (
  id TEXT PRIMARY KEY,                                   -- "m_..." (newId("m"))
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  role TEXT NOT NULL CHECK (role IN ('admin','editor','contributor','reader')),
  created_at TEXT NOT NULL,
  removed_at TEXT
);
CREATE TABLE keys (
  id TEXT PRIMARY KEY,                                   -- "k_..."
  member_id TEXT NOT NULL REFERENCES members(id),
  hash TEXT NOT NULL UNIQUE,                             -- SHA-256 of the plaintext key
  prefix TEXT NOT NULL,                                  -- first 16 characters, for recognition
  created_at TEXT NOT NULL, last_used_at TEXT, revoked_at TEXT
);
CREATE INDEX keys_member ON keys(member_id);

CREATE TABLE entries (
  id TEXT PRIMARY KEY, collection_id TEXT NOT NULL REFERENCES collections(id),
  slug TEXT, status TEXT NOT NULL CHECK (status IN ('draft','published')),
  data TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, published_at TEXT,
  deleted_at TEXT, trashed_with TEXT,
  created_by TEXT, updated_by TEXT,                      -- member ids; NULL = nobody's (e.g. imported)
  review_requested_at TEXT
);
-- entries_slug, entries_list: as in 0.3.0
CREATE TABLE entry_revisions (
  id TEXT PRIMARY KEY, entry_id TEXT NOT NULL,
  slug TEXT, status TEXT NOT NULL CHECK (status IN ('draft','published')),
  data TEXT NOT NULL, published_at TEXT,
  authored_by TEXT, replaced_by TEXT,                    -- member ids
  replaced_at TEXT NOT NULL
);
-- entry_revisions_entry: as in 0.3.0

INSERT INTO settings (key, value) VALUES ('schema_version', '1');
```

- `api_keys` is gone; `keys` replaces it.
- Names are unique **case-insensitively** (`Hana` and `hana` are one name) and are trimmed, 1–100 characters, with no control characters, which are today's key-name rules. (my call)
- A removed member keeps its row and its name, so history still shows who did what. Its name stays taken. (my call)
- `created_by`, `updated_by`, `authored_by` and `replaced_by` have no foreign key, because revisions and imported entries may name nobody.
  They hold member ids or NULL.
- `schema_version` starts at `1` for this new baseline and is a plain integer. While femtocms is experimental, a schema change
  edits `0001_init.sql` in place and bumps the number in it and in the code (one constant, `SCHEMA_VERSION`). (my call: number and policy)

### 4.2 Roles

| | reader | contributor | editor | admin |
|---|---|---|---|---|
| Read published entries, public and private collections | ✓ | ✓ | ✓ | ✓ |
| Read drafts, review requests, media list, trash, revisions; create preview URLs | | ✓ | ✓ | ✓ |
| Use `/mcp` | | ✓ | ✓ | ✓ |
| Create a draft | | ✓ | ✓ | ✓ |
| Create an entry as published | | | ✓ | ✓ |
| Edit, trash or restore a draft, request or withdraw review | own only | own only | any | any |
| Edit a published entry; publish or unpublish; trash or restore a published entry | | | ✓ | ✓ |
| Restore a revision | | same rule as editing the entry in its current state | ✓ | ✓ |
| Upload media, change alt text | | ✓ | ✓ | ✓ |
| Delete media, delete for good, empty the trash | | | | ✓ |
| Collections, members, keys, export, import, reset | | | | ✓ |

Notes:
- The "own only" cell for reader is empty: a reader cannot edit anything. "Own" means `created_by = caller's member id`. An entry with `created_by` NULL is nobody's own.
- A `single` collection's `PUT` follows the create rule when the entry does not exist yet, and the edit rule when it does, as today.
- Differences from WordPress (unchanged from 0.3.0): a contributor can upload media; there is no Author role; only an admin
  deletes for good (the trash never empties itself). The fourth difference in 0.3.0, per-key permission overrides, is gone.
- `reader` is the old read key: for a website's server reading non-public collections. Readers never see drafts and get 403 on `/mcp`.
- The binding rule from 0.3.0 still holds: **reader and contributor can never change what the public site shows, by any path.**

### 4.3 Who did it

- The request context carries the caller as `ctx.member: { id, name, role } | null`. It replaces `ctx.key` and `ctx.role`'s
  `member`/`read` values. The role type becomes `"public" | "reader" | "contributor" | "editor" | "admin"`.
- Writes store `ctx.member.id` where 0.3.0 stored `ctx.key.name`.
- The API and MCP **present names**: `createdBy`, `updatedBy`, `authoredBy` and `replacedBy` are the member's current name (string),
  or null when unknown. They are resolved with a join on `members` at read time. Ids stay internal. (my call)
- Who can see these fields is unchanged: callers that can see drafts (contributor, editor, admin).

### 4.4 Last-admin guard

An "active admin" is a member with role `admin`, `removed_at IS NULL`, and at least one key with `revoked_at IS NULL`.
These operations fail with `conflict` if they would leave zero active admins:
demoting an admin, removing an admin, and revoking a key.
Each is one conditional statement (or one batch whose guard is evaluated in SQL), so two concurrent calls cannot both win.
This follows the pattern of 0.3.0's `revokeKey`.

### 4.5 Keys

- **One prefix for all keys: `fcms_` + 32 alphanumeric characters.** The role lives on the member and can change, so the key must not encode it.
  `KEY_RE = /^fcms_[0-9a-zA-Z]{32}$/`. Only the hash and the first 16 characters are stored, as today.
- A key resolves to its member: `keys.revoked_at IS NULL AND members.removed_at IS NULL`. A key of a removed member is rejected
  like an unknown key (`unauthorized`), even though removal also revokes it, so the two checks back each other up.
- `last_used_at` bookkeeping is unchanged.
- The bootstrap key (used by `dev` and by `deploy`) is created by `bootstrapSql(plainKey, nowIso, { ifAbsent })` as **one batch of SQL**:
  1. upsert the member `owner`: insert it with role `admin` if it is absent; if it exists, set role `admin` and `removed_at = NULL`;
  2. insert the key for that member (`INSERT OR IGNORE`, keyed by the unique hash).

  The bootstrap is the recovery path: whoever controls the Cloudflare account can always get an admin back.
  Both `dev` and `deploy` use the name `owner`; 0.3.0 used `local` for dev and `init` for production. (my call: name `owner`, and the upsert re-promotes)

### 4.6 HTTP API

New:
| Method and path | Who | What |
|---|---|---|
| `GET /api/me` | any key | `{ member: { id, name, role } }`. 401 without a key. |
| `GET /api/members` | admin | Members, newest first, removed ones included, each with its keys (`id, prefix, createdAt, lastUsedAt, revokedAt`); never hashes |
| `POST /api/members` | admin | `{ name, role }` → `{ member, key }`: creates the member and its first key |
| `PATCH /api/members/:member` | admin | `{ name?, role? }`: rename and/or change role (last-admin guard) |
| `DELETE /api/members/:member` | admin | Remove: sets `removed_at` and revokes all keys in one batch (last-admin guard). Idempotent |
| `POST /api/members/:member/keys` | admin | `{ replace?: boolean }` → `{ key, info }`. With `replace`, the member's other active keys are revoked in the same batch |

Changed: `DELETE /api/keys/:id` revokes one key (last-admin guard).

Removed: `GET /api/keys` and `POST /api/keys`; the member list carries the keys.

`:member` accepts a member id (`m_...`) or a name, like entries accept an id or a slug. (my call)
An operation on a removed member returns `not_found` (with a hint that the member was removed), except `GET /api/members`, which lists them.
Adding a member whose name is taken by a removed member returns `conflict` with the hint "That name belonged to a removed member; pick another name." (my call)

OpenAPI: the security scheme and the intro describe the four roles instead of key kinds and permissions.
Every operation's description says which roles may call it, using the role names from §4.2.

### 4.7 MCP

- `/mcp` accepts contributor, editor and admin keys. Readers get 403, as read keys do today.
- Tool registration is by role: each role sees exactly the tools it may use. The same core checks still run inside every tool.
- The instructions are one fixed text per role (three texts), not assembled from permission flags.
  They keep 0.3.0's workflow: draft → preview link and human approval → `request_review` for contributors, and publish for editors.
  The first line names the caller: `You are connected as "hanako" (contributor) on "<site>".` (my call)
- The admin tools `create_key`, `list_keys` and `revoke_key` become:
  - `list_members`
  - `add_member` (`name`, `role`) → member and key
  - `update_member` (`member`, `name?`, `role?`)
  - `remove_member` (`member`; destructive)
  - `create_member_key` (`member`, `replace?`)
  - `revoke_key` (`id`; destructive)

### 4.8 CLI

New or changed:
| Command | What |
|---|---|
| `members list` | One row per member: name, role, state (active/removed), and its active keys as `id (prefix…, last used …)` |
| `members add <name> --role <role>` | Creates the member and prints its first key once (like today's `keys create`) |
| `members set-role <name> <role>` | Changes the role |
| `members rename <name> <new-name>` | Renames |
| `members remove <name>` | Removes, after a confirmation prompt; non-interactive use needs `--yes` (my call) |
| `keys create <member> [--replace]` | Gives an existing member another key, or a replacement |
| `keys revoke <id>` | Unchanged |
| `invite <name> [--role contributor\|editor] [--replace]` | See below |
| `dev --reset` | See §4.9 |
| `login --url --key` | Verifies the key with `GET /api/me` and accepts **any** role. It prints the member name and role. (my call; 0.3.0 required an admin key) |

`invite <name>`:
- If no member has that name, it creates the member with `--role` (default `contributor`) and its first key.
- If the member exists and is active, it adds a key to it. With `--replace` it also revokes the member's other keys.
  If `--role` is given and differs from the member's role, it stops with "hanako is a contributor; change the role with `members set-role` first". It does not change the role silently. (my call)
- If the member is an admin or a reader, it stops: invite is for teammates who write. Use `keys create` instead. (my call)
- If the name belongs to a removed member, it stops with the same hint as the API.
- The message is 0.3.0's text, with the can/cannot lines and the workflow taken from the role (two variants: contributor and editor).
  It still contains only the new key, still warns when the connection is local, and `--json` still returns `{ key, info, message }`.

Removed: `init`; `keys list` (use `members list`); `keys create --name/--role/--allow/--deny`.

### 4.9 Schema version check

- `dev`, `deploy` (the provisioning step) and `upgrade` read `settings.schema_version` from the target D1 database
  **before** applying migrations. Local databases are read through `cf d1 ... --local`, remote ones through `cf d1`
  pinned to the site's account. The builder picks the exact `cf` command and the output parsing.
- The outcomes:
  - **No tables yet** (a new database): continue.
  - **`schema_version` equals the package's `SCHEMA_VERSION`**: continue. Applying migrations is then a no-op.
  - **Anything else** (an `entries` table exists but `schema_version` is missing, which means a 0.3.x site, or it is a different number):
    stop before changing anything, and print exact recovery steps for that database. The steps differ by target:
    - Local: `femtocms dev --reset` (deletes the local database and media, keeps `.femtocms/local.json`'s port and production link, and issues a new owner key);
      or delete `.femtocms/` and run `femtocms dev`. To keep content, first run `femtocms --local export --out <dir>` while the old version still serves it.
    - Production: `femtocms export --out <dir>` → `femtocms destroy` → `femtocms deploy` → `femtocms import <dir>`.
      Members and keys are not carried over, so invite people again.
- The check does not live in the Worker. Every schema change reaches a database through these three commands. (my call)
- Why the check is needed: D1 remembers applied migrations **by file name**. An edited `0001_init.sql` would never be applied again,
  and a new Worker would run on the old tables without any message. This check is what turns "no compatibility" into "fails loudly".
- `export` and `destroy` keep working against an older site, because they use only HTTP and `cf`.
  The CLI must not reject an old-format key (`fcms_admin_...`) before sending it. (my call)

### 4.10 Removals (0.1.0 leftovers and the permission model)

- `init`: the command, `runInit`, `InitOpts`, and `provision`'s `makeCurrent` option, which only init used.
  Every message that says "run femtocms init" now says `femtocms dev` / `femtocms deploy` (for example `siteOf`'s errors,
  "No site is configured. Run femtocms init or femtocms login", the `--confirm` hints in admin.ts, and comments in deploy-local.ts).
- `sitesDir()` and the `rmSync` of 0.1.0's per-site wrangler config in `destroy`.
- The "0.1.0 shape" comments, and `upgrade`'s "works on sites saved by 0.1.0 too" note.
- Migrations `0002_member_keys.sql` and `0003_entry_revisions.sql`, which are folded into `0001_init.sql`.
- `worker/src/core/permissions.ts`. Its replacement is a small `roles.ts`: the `MemberRole` type, the role list, and the helpers the
  access checks need, such as `canSeeDrafts(role)`, `canPublish(role)` and `isStaff(role)`. The CLI and the Worker share it.
- `keyKind` and everything that prints "custom".
- The 0.3.1 same-name warnings branch is not merged. Unique member names make it unnecessary.

### 4.11 Docs

- README: the Commands table shows `members ...`, `keys create <member>` and `invite`; `init` is gone.
- docs/reference.md: a "Members and roles" section replaces "Keys and permissions". It holds the §4.2 table, the WordPress differences,
  the recovery steps for a schema mismatch, and the note that export does not carry members.
- `guide news`: unchanged, except that it uses the new key format in examples, if any appear.

## 5. Approaches considered

1. **Keep name-keyed keys (0.3.0) and add warnings (0.3.1).** It changes the least, but identity stays implicit: renames break history,
   role changes need a key rotation, and collisions can only be warned about. Rejected: it patches the symptom.
2. **Members and keys (chosen).** A small `members` table holds identity and role, and keys are credentials only.
   It adds one table and removes the permission model, so the system ends up simpler than 0.3.0.
3. **Full user accounts with login** (passwords or magic links, sessions, maybe a UI). It is what a hosted CMS needs, but it contradicts
   "no UI, AI connects with a key". It would add email delivery, session storage and account recovery. Rejected as out of scope.

Within approach 2, two options were set aside:
- **Roles plus optional per-member overrides.** Rejected because it brings back the combinatorics this release removes.
  If a real need appears, add a fifth role.
- **A role-encoding key prefix (`fcms_admin_` etc.).** Rejected because roles change and keys do not.

## 6. Left to the builder

- The exact `cf` command and output parsing used to read `schema_version` (§4.9). It must work for `--local` and for remote databases.
- How `dev --reset` removes the local D1 and R2 state, as long as `local.json`'s `port` and `production` survive and a new owner key is issued.
- The SQL shape of the last-admin guards (§4.4), as long as each operation is a single statement or batch that concurrent callers cannot both pass.
- How `GET /api/members` nests keys (one query with a join, or two queries).
- Names in error messages and hints, in the existing style (English, with a `hint` that says what to do next).
- Whether the shared roles module lives at `worker/src/core/roles.ts` or in an existing pure module.
- Test file layout.

## 7. Testing focus

- **No path lets a contributor or reader change the public site**:
  - publish, unpublish, or create as published;
  - edit a published entry;
  - trash or restore a published entry;
  - restore a revision onto a published entry;
  - `PUT` an existing single entry;
  - delete media.
  Each must be rejected over HTTP, and the matching MCP tools must be absent.
- **Ownership by id**: a contributor edits their draft with a second key, and again after a rename. A draft created by another member, or with `created_by` NULL, is refused.
- **Removal**: a removed member's keys get 401 at once, and their entries and revisions still show their name.
- **Last admin**: with one admin, demote, remove and revoking their last key are all refused. Two concurrent demotes of two admins cannot both succeed.
- **Names**: a duplicate name, including one that differs only in case, is a conflict. A removed member's name is a conflict with the hint. Renaming changes `createdBy` in responses.
- **invite**:
  - a new member;
  - an existing member, which adds a key;
  - `--replace`, which revokes the others;
  - a role mismatch;
  - an admin or reader target;
  - a removed name.
  The message never contains the caller's key.
- **Schema check** for `dev`, `deploy` and `upgrade`:
  - a new database passes;
  - a matching version passes;
  - a 0.3.x database (`entries` exists, no `schema_version`) stops with the right recovery text;
  - a different number stops.
  Nothing is applied in the failing cases.
- **Bootstrap**:
  - `dev` run twice keeps one owner and one key;
  - `deploy` re-run with a lost key adds a key to `owner` and re-promotes it if it had been demoted;
  - the plaintext key never appears in the SQL.
- `login` works with every role and fails with 401 on a bad key.
- Role-play: give the invite text for a contributor to a fresh AI. It drafts, shares a preview and requests review without publishing, as in 0.3.0.
- Real Cloudflare (with the owner's approval): `deploy` a new site, then `upgrade`, then `destroy`. Also check that a 0.3.x production site is refused by `upgrade` with the recovery text.
