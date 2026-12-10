# femtocms: members and keys (0.4.0) — design

2026-12-11. Base: femtocms 0.3.0 (main, 566e674). To be released as 0.4.0.
This design supersedes the branch `feat/key-name-warnings` (the 0.3.1 same-name warnings), which is not merged.

## 1. Why

In 0.3.0 a person exists only as the **name of a key**. A key carries its role and its permissions. Every
"who" in the database is that name as a string: an entry's `created_by` and `updated_by`, and a revision's `authored_by` and `replaced_by`.
That arrangement is already straining:

- Two keys that happen to share a name are treated as one person. 0.3.1 had to add warnings to paper over this.
  The warnings are only a symptom: identity should be defined in one place and be unique.
- A person's rights cannot be changed. Making Hanako an editor means creating a new key and revoking the old one,
  because the rights live on the key, not on her.
- A person cannot be renamed. Ownership and history point at the name string, so a rename cuts every link.
- The five-permission model (`write_drafts`, `edit_others`, `publish`, `edit_published`, `upload_media`, plus
  `--allow` and `--deny`) creates 31 combinations. That combinatorics runs through the MCP tool registration, the MCP instructions, the invite
  text, the OpenAPI wording and the tests. It includes combinations nobody needs, such as "can publish but cannot edit drafts".
- `invite` is a second verb for "make a member and give them a key". It has its own rules that overlap with `keys create`.

femtocms is the owner's own experiment. It is public on GitHub and npm only so that real-world installs and AI use
can be tested. Compatibility does not matter, and the owner prefers a cleaner, simpler design. This release
therefore also removes the leftovers from 0.1.0 and resets the database schema to a single file.

## 2. Owner's decisions (binding)

1. **Members and keys are separate.** A member is a person, or a service such as a website's server. It has a name and a role.
   A key is only a credential, and it belongs to one member.
2. **Four fixed roles**: `admin`, `editor`, `contributor`, `reader`. There are no per-key permissions and no `--allow`/`--deny`.
   The five-permission model is removed entirely. The roles follow the WordPress ideas, with the differences noted in §4.2.
3. Ownership (`created_by`), `updated_by`, and a revision's `authored_by`/`replaced_by` store the **member id**.
   Renaming a member changes only what is displayed.
4. **Plain CRUD verbs, and no `invite` command.**
   - `members add | list | set-role | rename | remove`
   - `keys create <member> [--invite] [--replace]`
   - `keys list [member]`
   - `keys revoke <id>`

   `keys create` prints the key. With `--invite` it prints the key-bearing handover message instead: 0.3.0's invite text, adapted to roles.
   `--replace` revokes the member's other keys.
   `keys create` for an unknown member is an error with the hint "run members add <name> --role ... first"; it never creates a member.
   HTTP and MCP mirror this shape (add a member; create a key for a member). The handover message is CLI-only,
   because the plaintext key exists only at the moment it is created.
5. A role change applies to all of the member's keys at once. Removing a member revokes all of their keys and keeps their records and history.
6. **The owner is a fixed, protected admin.**
   - Its id is fixed as `u_owner`, and its initial name is `owner`. It can be renamed.
   - It cannot be removed or demoted, and its last active key cannot be revoked.
   - This replaces any general last-admin logic: other admins are ordinary and can be removed or demoted freely.
   - Bootstrap finds the owner **by id**, never by name, and inserts it only when absent.
7. **Export includes members and key hashes.** Import upserts members by id and inserts keys by id and hash, ignoring duplicates.
   Old keys, including the owner's MCP key, keep working after a rebuild.
   Export files are therefore credential-adjacent and must be kept private. The hashes cannot be reversed into keys.
8. **Adding the name of a removed member revives that member.** It clears `removed_at` and applies the given role.
   Their old drafts and history are theirs again, and the output says the member was restored.
9. **`login` accepts any role.** It verifies the key with `GET /api/me`, so teammates can use the CLI with their own keys.
10. The schema is squashed into one file (`0001`). A **schema version** is stored in the database. `dev`, `deploy` and `upgrade`
    check it, and on a mismatch they stop and print the local-first rebuild procedure (§4.9). There is no compatibility code anywhere.
11. The 0.1.0 leftovers go:
    - the `init` command (the only path is `dev` → `deploy`);
    - the cleanup of 0.1.0's wrangler `sites/` directory in `destroy`;
    - the "0.1.0 shape" handling and its comments.

    `upgrade` stays.
12. The version is 0.4.0. These stay as they are:
    - no UI and no login;
    - key-based access over MCP, CLI and HTTP;
    - review requests, revisions and preview tokens;
    - `guide`, `check` and `--preset`.

## 3. Goals, non-goals, anti-goals

Goals
- An admin manages people, not key strings. They can add a member with a role, change the role, rename, remove or revive a member,
  and give a member one or more keys.
- "Own draft" means "created by this member", whichever of the member's keys was used, before or after a rename.
- Every permission check reads as a role check, with four roles to reason about instead of 31 combinations.
- A teammate is onboarded with two commands: `members add hanako --role contributor`, then `keys create hanako --invite`.
  Rotating her key is `keys create hanako --invite --replace`.
- A rebuild of a site (§4.9) keeps the content, the members and the existing keys.
- A site created by 0.3.x, or a local `.femtocms/` from 0.3.x, is detected and refused, with the rebuild steps printed. It is never half-migrated.

Non-goals
- Login, passwords, sessions, or any UI. A member authenticates only with a key.
- Per-collection rights, such as "can only write news".
- An Author role that publishes only its own entries.
- Key expiry.
- Exporting revisions. A rebuild starts entry history afresh. (my call)
- A migration path for 0.3.x data in place. The path is the rebuild procedure.

Anti-goals (failure even if it "works")
- A contributor or reader changing what the public site shows, by any path:
  trash or restore, revision restore, review request, single-collection `PUT`, media.
- Two members with one name, or a key without a member.
- A site without its owner, or with an owner that cannot sign in.
- `dev`, `deploy` or `upgrade` running a new Worker on an old database without saying so.
- Bringing back permission flags or per-key overrides "just in case".

## 4. Decisions

### 4.1 Data model (the whole `0001_init.sql`)

The single migration file creates the full schema. Tables not mentioned are unchanged from 0.3.0
(`collections`, `media`, and `settings` keep their columns).

```sql
CREATE TABLE members (
  id TEXT PRIMARY KEY,                                   -- "u_owner" for the owner, else newId("u")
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
  created_by TEXT, updated_by TEXT,                      -- member ids; NULL = nobody's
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
- Names are unique **case-insensitively**, so `Hana` and `hana` are one name. (my call)
  They follow today's key-name rules: trimmed, 1–100 characters, no control characters.
- A removed member keeps its row and its name, so history still shows who did what, and the member can be revived (§4.6).
- `created_by`, `updated_by`, `authored_by` and `replaced_by` have no foreign key, because revisions and imported entries may name
  a member that does not exist. They hold member ids or NULL.
- `schema_version` starts at `1` for this new baseline and is a plain integer. (my call: number and policy)
  While femtocms is experimental, a schema change edits `0001_init.sql` in place and bumps the number in it and in the code.
  The number in the code is one constant, `SCHEMA_VERSION`.

### 4.2 Roles

| | reader | contributor | editor | admin |
|---|---|---|---|---|
| Read published entries, public and private collections | ✓ | ✓ | ✓ | ✓ |
| Read drafts, review requests, media list, trash, revisions; create preview URLs | | ✓ | ✓ | ✓ |
| Use `/mcp` | | ✓ | ✓ | ✓ |
| Create a draft | | ✓ | ✓ | ✓ |
| Create an entry as published | | | ✓ | ✓ |
| Edit, trash or restore a draft; request or withdraw review | | own only | any | any |
| Edit a published entry; publish or unpublish; trash or restore a published entry | | | ✓ | ✓ |
| Restore a revision | | same rule as editing the entry in its current state | ✓ | ✓ |
| Upload media, change alt text | | ✓ | ✓ | ✓ |
| Delete media, delete for good, empty the trash | | | | ✓ |
| Collections, members, keys, export, import, reset | | | | ✓ |

- "Own" means `created_by = caller's member id`. An entry whose `created_by` is NULL belongs to nobody.
- A `single` collection's `PUT` follows the create rule when the entry does not exist yet and the edit rule when it does, as today.
- Three differences from WordPress, unchanged from 0.3.0:
  - a contributor can upload media;
  - there is no Author role;
  - only an admin deletes for good, and the trash never empties itself.

  0.3.0 had a fourth difference, per-key permission overrides, and it is gone.
- `reader` replaces the old read key. It is for a website's server reading non-public collections. Readers never see drafts and get 403 on `/mcp`.
- The binding rule from 0.3.0 still holds: **readers and contributors can never change what the public site shows, by any path.**

### 4.3 Who did it

- The request context carries the caller as `ctx.member: { id, name, role } | null`. It replaces `ctx.key`, and the role type becomes
  `"public" | "reader" | "contributor" | "editor" | "admin"`.
- Writes store `ctx.member.id` where 0.3.0 stored `ctx.key.name`.
- The API and MCP present `createdBy`, `updatedBy`, `authoredBy` and `replacedBy` as the member's **current name**.
  The name is resolved with a join on `members` at read time. The field is null when the member is unknown. (my call)
- Who can see these fields is unchanged: contributors, editors and admins, the roles that can see drafts.

### 4.4 The owner

- The owner is the member with id `u_owner`. Its role is always `admin`, and it is never removed.
- These operations fail with `conflict` and a hint:
  - changing the owner's role;
  - removing the owner;
  - revoking the owner's last active key (`keys create owner --replace` is the way to rotate it);
  - importing data that would demote or remove the owner (§4.7 forces it back).
- The "last active key" guard is one conditional statement, so two concurrent revokes cannot both succeed. It follows 0.3.0's `revokeKey` pattern.
- Other admins are ordinary members. They can be demoted or removed freely, because the owner always remains.
- The owner can be renamed like anyone else.

### 4.5 Keys and bootstrap

- **All keys share one prefix: `fcms_` + 32 alphanumeric characters.** The role lives on the member and can change, so the key must not encode it.
  `KEY_RE = /^fcms_[0-9a-zA-Z]{32}$/`. Only the hash and the first 16 characters are stored, as today.
- A key resolves to its member when `keys.revoked_at IS NULL AND members.removed_at IS NULL`. A key of a removed member is rejected like
  an unknown key (`unauthorized`), even though removal also revokes it, so the two checks back each other up.
- `last_used_at` bookkeeping is unchanged.
- **Bootstrap** is `bootstrapSql(plainKey, nowIso)`, one batch of SQL, and it never contains the plaintext key:
  1. `INSERT OR IGNORE` the member `u_owner` with name `owner` and role `admin`. An existing owner keeps its name.
  2. `INSERT OR IGNORE` a key for `u_owner`, keyed by the unique hash.

  It never looks a member up by name. In both `dev` and `deploy` the bootstrap runs before any import is possible, so another member
  called `owner` cannot exist when the owner is first inserted. If it ever does, the bootstrap fails with a clear error instead of
  picking another name.
- **Member id prefix:** members use `u_` (`newId("u")`), and the owner is `u_owner`. `m_` is already taken by media ids.
- **dev**:
  1. Run the bootstrap with the key in `.femtocms/local.json`.
  2. Then check that this key is an active key of `u_owner`, by reading the `keys` row by hash.
  3. If it is not (it was revoked, or the database was replaced by an import), generate a new key, run the bootstrap with it,
     rewrite `local.json`, and say so in the summary.
- **deploy**:
  1. Check the saved profile key with `GET /api/me`. It counts only if the response is `member.id === "u_owner"`.
  2. Otherwise, generate a new owner key, register it through the bootstrap SQL, and save it in the profile.
     A new key prints the MCP setup line again, as today.

### 4.6 HTTP API

| Method and path | Who | What |
|---|---|---|
| `GET /api/me` | any key | `{ member: { id, name, role } }`. 401 without a valid key |
| `GET /api/members` | admin | Members, newest first, removed ones included: `id, name, role, createdAt, removedAt` |
| `POST /api/members` | admin | `{ name, role }` → `{ member, restored }`. See the rules below this table |
| `PATCH /api/members/:member` | admin | `{ name?, role? }`. The owner's role cannot change |
| `DELETE /api/members/:member` | admin | Remove: sets `removed_at` and revokes all keys in one batch. The owner cannot be removed. Idempotent |
| `GET /api/keys[?member=:member]` | admin | Keys, newest first, revoked ones included: `id, member (id and name), prefix, createdAt, lastUsedAt, revokedAt`. Never hashes |
| `POST /api/members/:member/keys` | admin | `{ replace?: boolean }` → `{ key, info }`. With `replace`, the member's other active keys are revoked in the same batch |
| `DELETE /api/keys/:id` | admin | Revoke one key. The owner's last active key is refused |

Rules for `POST /api/members`:
- A new name creates the member, and `restored` is false.
- The name of a removed member revives that member: it clears `removed_at`, applies the given role, and returns `restored: true`.
- The name of an active member is a `conflict`. Its hint names the role change, `members set-role`.

Other rules:
- `:member` accepts a member id (`u_...`) or a name, the way entries accept an id or a slug. (my call)
- Creating a key for a removed or unknown member returns `not_found`. The hint is "run members add <name> --role ... first",
  which also revives a removed member.

OpenAPI: the security scheme and the intro describe the four roles instead of key kinds and permissions.
Each operation's description names the roles that may call it.

### 4.7 Export and import

- The export format stays `femtocms-export`, version 1. Members, keys and authorship are new, **optional** fields. (my call)
  A file exported from a 0.3.x site has none of them and still imports as content only. This is no compatibility code:
  absent optional fields are simply not written.
  - `members: [{ id, name, role, createdAt, removedAt }]`
  - `keys: [{ id, memberId, hash, prefix, createdAt, revokedAt }]`. `lastUsedAt` is not exported.
  - Entries carry `createdBy`, `updatedBy` (member ids) and `reviewRequested`, so ownership and pending reviews survive a rebuild. (my call)
- **Import** stays admin-only and all-or-nothing, as today.
  - Members are upserted by id: name, role and `removedAt` come from the file.
    The owner (`u_owner`) always stays an admin and is never removed, whatever the file says.
    A name that belongs to a different id on the target is a validation error that names both. (my call)
  - Keys are inserted by id with `INSERT OR IGNORE`. A key whose id or hash already exists is skipped, so a key never changes owner through an import.
    A key whose `memberId` is neither in the file nor on the target is a validation error.
  - Entries keep `createdBy` and `updatedBy` from the file when present. Otherwise the 0.3.0 behaviour applies:
    `created_by` is NULL for new entries, and `updated_by` is the importer.
- **The export file is credential-adjacent.** Key hashes cannot be reversed into keys. But anyone who imports the file into a site they
  control makes all of those keys valid on that site, and the file holds every member's name and role.
  The reference and the `export` command's output say to keep the file private. (my call: the CLI prints a one-line notice after export)
- `deploy`'s first transfer from local to production uses export and import, so it now carries the members and keys too.
  A teammate's key made locally then works in production. A teammate's key made in production also survives a rebuild.

### 4.8 MCP

- `/mcp` accepts contributor, editor and admin keys. Readers get 403, as read keys do today.
- Tools are registered by role, so each role sees exactly the tools it may use. The same core checks still run inside every tool.
- The instructions are one fixed text per role (three texts), not assembled from permission flags.
  They keep 0.3.0's workflow: draft, then a preview link and human approval, then `request_review` for contributors or publish for editors.
  The first line names the caller: `You are connected as "hanako" (contributor) on "<site>".` (my call)
- The admin tools `create_key`, `list_keys` and `revoke_key` are replaced by tools that mirror the HTTP API:
  - `list_members`
  - `add_member` (`name`, `role`) → `{ member, restored }`
  - `update_member` (`member`, `name?`, `role?`)
  - `remove_member` (`member`; destructive)
  - `list_keys` (`member?`)
  - `create_key` (`member`, `replace?`) → `{ key, info }`. The description says to hand the key to the human right away.
  - `revoke_key` (`id`; destructive)

  No MCP tool produces the handover message.

### 4.9 Schema version check and the rebuild procedure

- `dev`, `deploy` and `upgrade` read `settings.schema_version` from the database they are about to use, **before** applying migrations.
  - `deploy` checks the **local** database first, before it provisions anything in production. It then checks the production database
    before it applies migrations there.
  - `upgrade` checks the production database.
  - Local databases are read through `cf d1 ... --local`, and remote ones through `cf d1` pinned to the site's account.
    The builder picks the exact command and the output parsing.
- Outcomes:
  - **No tables yet**, a new database: continue.
  - **`schema_version` equals `SCHEMA_VERSION`**: continue. Applying migrations is then a no-op.
  - **Anything else**: stop before changing anything, and print the procedure below.
    This covers an `entries` table without `schema_version`, which means a 0.3.x site, and a different version number.
- **Rebuild procedure (local-first)**, printed with the real profile and folder names filled in:
  1. `femtocms export --out <dir>` — export production while the old version still serves it
  2. `femtocms destroy` — remove the production site
  3. `femtocms dev --reset` — recreate the local database with the new schema. It keeps `local.json`'s port and production link,
     clears its transfer mark, and issues a new owner key if needed (§4.5).
  4. `femtocms --local import <dir>` — load the exported content, members and keys into the local site
  5. `femtocms deploy` — create production again and move the local content there

  For a site without a local folder, run `femtocms dev` in an empty folder first, and use that folder for steps 3–5.
  When only the local database is outdated, steps 1, 2 and 5 are not needed.
  To keep local content in that case, run `femtocms --local export --out <dir>` with the old version first.
  `deploy` gets no new mode.
- The check does not live in the Worker, because every schema change reaches a database through these three commands. (my call)
- The check is needed because D1 remembers applied migrations **by file name**. An edited `0001_init.sql` would never be applied again,
  and a new Worker would run on the old tables without any message. This check turns "no compatibility" into "fails loudly".
- `export` and `destroy` keep working against an older site, because they use only HTTP and `cf`.
  The CLI must not reject an old-format key (`fcms_admin_...`) before sending it. (my call)

### 4.10 CLI

| Command | What |
|---|---|
| `members list` | One row per member: name, role, state (active or removed), number of active keys, created |
| `members add <name> --role <admin\|editor\|contributor\|reader>` | Adds the member, or revives a removed one ("Restored hanako (contributor)"). It prints no key |
| `members set-role <name> <role>` | Changes the role |
| `members rename <name> <new-name>` | Renames |
| `members remove <name>` | Removes the member and revokes its keys, after a confirmation prompt. Non-interactive use needs `--yes`. (my call) |
| `keys create <member> [--invite] [--replace]` | Prints the new key once. With `--invite`, prints the handover message instead. With `--replace`, revokes the member's other keys |
| `keys list [member]` | id, member, prefix, created, last used, state |
| `keys revoke <id>` | Unchanged |
| `dev --reset` | See §4.9 |
| `login --url --key` | Verifies with `GET /api/me`, accepts any role, and prints the member name and role |

The handover message from `keys create --invite`:
- It is 0.3.0's invite text with the can/cannot lines and the workflow taken from the member's role.
  There are three variants: contributor, editor and admin.
  For a reader, `--invite` is an error, because readers cannot use MCP. Its hint says to use the key in a server and read through the HTTP API. (my call)
- It contains only the new key. It warns when the connection is the local site, which a teammate cannot reach.
  With `--json`, the output is `{ key, info, message }`.

Removed:
- `init`;
- `invite`;
- `keys create --name/--role/--allow/--deny`;
- `keys list`'s permission and kind columns.

### 4.11 Removals (0.1.0 leftovers and the permission model)

- `init`: the command, `runInit`, `InitOpts`, and `provision`'s `makeCurrent` option, which only `init` used.
  Every message that says "run femtocms init" now points to `femtocms dev` and `femtocms deploy`. These include:
  - `siteOf`'s errors;
  - "No site is configured. Run femtocms init or femtocms login";
  - the `--confirm` hints in admin.ts;
  - comments in deploy-local.ts.
- `invite`: the command and its file. The message builder moves to the code behind `keys create --invite`.
- `sitesDir()`, and the `rmSync` in `destroy` that removes 0.1.0's per-site wrangler config.
- The "0.1.0 shape" comments, and `upgrade`'s note that it "works on sites saved by 0.1.0 too".
- Migrations `0002_member_keys.sql` and `0003_entry_revisions.sql`. Their content moves into `0001_init.sql`.
- `worker/src/core/permissions.ts`.
  A small shared pure module replaces it: the role type, the role list, and the helpers the access checks need,
  such as `canSeeDrafts(role)`, `canPublish(role)` and `isStaff(role)`.
- `keyKind`, and everything that prints "custom".
- The 0.3.1 same-name warnings branch is not merged. Unique member names make it unnecessary.

### 4.12 Docs

- README: the Commands table shows `members ...` and `keys ...`. `init` and `invite` are gone.
  The onboarding line reads "`members add <name> --role contributor`, then `keys create <name> --invite`".
- docs/reference.md:
  - a "Members and roles" section replaces "Keys and permissions". It holds the §4.2 table, the WordPress differences and the owner rules;
  - the export section says what the file now contains and that it must be kept private;
  - the rebuild procedure (§4.9).

## 5. Approaches considered

1. **Keep keys keyed by name (0.3.0) and add warnings (0.3.1).** This changes the least, but identity stays implicit.
   Renames break history, a role change needs a key rotation, and collisions can only be warned about. Rejected: it patches the symptom.
2. **Members and keys (chosen).** A small `members` table holds identity and role, and keys are only credentials.
   This adds one table and removes the permission model and `invite`, so the result is simpler than 0.3.0.
3. **Full user accounts with login**: passwords or magic links, sessions, maybe a UI. A hosted CMS needs this, but it contradicts
   "no UI, AI connects with a key", and it adds email delivery, session storage and account recovery. Rejected as out of scope.

Within approach 2, these options were set aside:
- **Roles plus optional per-member overrides.** They bring back the combinatorics. If a real need appears, add a fifth role.
- **A key prefix that encodes the role** (`fcms_admin_` and so on). Roles change and keys do not.
- **A separate `invite` verb.** It duplicates `members add` plus `keys create` and needs its own rules. `--invite` is now only an output format.
- **A general "last admin" guard.** One fixed owner is simpler to reason about, and it is also the bootstrap's recovery anchor.

## 6. Left to the builder

- The exact `cf` command and output parsing that read `schema_version` (§4.9). It must work both with `--local` and against remote databases.
- How `dev --reset` removes the local D1 and R2 state. It must keep `local.json`'s `port` and `production`, and clear `transferredAt`.
- How dev checks that the saved key is an active owner key (§4.5). A SQL read or a request after start are both fine.
- The SQL shape of the owner's last-key guard. It must be a single statement or batch that concurrent callers cannot both pass.
- The free name chosen when bootstrap meets another member named `owner`.
- Names in error messages and hints, in the existing style: English, with a `hint` that says what to do next.
- Where the shared roles module lives. Test file layout.

## 7. Testing focus

- **No path lets a contributor or reader change the public site.** Each of these must be rejected over HTTP, and the matching MCP tools must be absent:
  - publish, unpublish, or create an entry as published;
  - edit a published entry;
  - trash or restore a published entry;
  - restore a revision onto a published entry;
  - `PUT` an existing single entry;
  - delete media.
- **Ownership by id**: a contributor edits their draft with a second key, and again after a rename.
  A draft created by another member, or with `created_by` NULL, is refused.
- **Remove and revive**:
  - a removed member's keys get 401 at once, and their entries and revisions still show their name;
  - `members add` with that name restores the member with the new role and returns `restored: true`;
  - after the restore, their old drafts are editable by them again with a new key;
  - the old keys stay revoked.
- **The owner**:
  - demoting or removing `u_owner` is refused;
  - revoking its last active key is refused;
  - `--replace` on the owner works;
  - two concurrent revokes of the owner's last two keys cannot both succeed;
  - another admin can be demoted and removed;
  - the owner can be renamed, and bootstrap still finds it by id.
- **Names**: a duplicate name, including one that differs only in case, is a conflict for an active member. Renaming changes `createdBy` in responses.
- **Keys**:
  - `keys create` for an unknown member fails with the hint, and no member is created;
  - `--replace` revokes the others in the same batch;
  - `--invite` output for contributor, editor and admin never contains the caller's key;
  - `--invite` for a reader is an error.
- **Export and import**:
  - a round trip keeps the members, the keys, `createdBy` and `updatedBy`, and the review flags;
  - an old key works on the rebuilt site;
  - a key with an existing id or hash is skipped;
  - the owner stays an admin even if the file says otherwise;
  - a name clash with a different id is a validation error;
  - a 0.3.x export without the new fields imports as content only.
- **Schema check** for `dev`, `deploy` and `upgrade`:
  - a new database passes, and a matching version passes;
  - a 0.3.x database (an `entries` table without `schema_version`) stops with the procedure;
  - a different number stops;
  - nothing is applied in the failing cases;
  - `deploy` with an outdated local database stops before any Cloudflare call.
- **Bootstrap**:
  - `dev` run twice keeps one owner and one key;
  - `dev` after the saved key was revoked issues a new key and rewrites `local.json`;
  - `deploy` re-run with a lost profile key, or with a non-owner key, issues a new owner key;
  - the plaintext key never appears in the SQL.
- `login` works with every role and fails with 401 on a bad key.
- Role-play: give a fresh AI the `keys create --invite` text for a contributor. It should draft, share a preview and request review without publishing, as in 0.3.0.
- Real Cloudflare, with the owner's approval:
  - run the full rebuild procedure from a 0.3.x production site;
  - check that `upgrade` refuses a 0.3.x site;
  - check that the owner's MCP key from before the rebuild still works afterwards.
