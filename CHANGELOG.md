# Changelog

Release notes for femtocms. Until 1.0, a release may remove things instead of keeping them for compatibility. Each entry says what changed and, where it matters, what to do.

## 0.38.1 (2026-12-22)

Role descriptions that fit any work, not only a website. No role, right or API changes, and no database change.

### Changed

- The MCP instructions for people who can invite others say how to choose between contributor and editor by what the person does: a contributor writes their own drafts and an editor finalizes them (an article's writer, someone who files an expense or a daily report); people who must read each other's drafts are editors.
- The reference describes contributor and editor the same way.

## 0.38.0 (2026-12-22)

Reading the log from where you left off. An AI that works with others can now see exactly what changed since its last look, cheaply, by passing back the row id the last answer gave it. femtocms still notifies no one: each AI looks by itself. No database change.

### Added

- **`after` on the activity log.** `GET /api/activity?after=<id>`, `femtocms activity --after <id>` and MCP `list_activity` with `after` read the rows after that row id, oldest first, as far as the caller may read (the same rule as before). The answer is `{ items, limit, after, nextAfter, hasMore }`: pass `nextAfter` back next time to get every later row exactly once, with no gap and no repeat, however many rows arrive meanwhile. `nextAfter` is the last row returned when the page filled up, else the last row examined, else `after` itself; `hasMore: true` means rows lay past it, so look again now. `after=0` starts at the oldest row kept. It goes with every filter and `limit`.
- **A bounded look.** One request examines at most as many rows past `after` as the site's list maximum (1,000 on Workers Paid, 100 on Free), so a look over rows the caller cannot read may return no items yet move `nextAfter` on, and rows it cannot read are not examined again on the next look. Measured locally, a look with nothing new reads 2 database rows, a look over 20 new rows about 41 to 43, and a whole window at most about twice the window. `nextAfter` may be the id of a row the caller cannot read: it shows that something happened after the caller's last readable row, never what or where (the ids of readable rows already show gaps).
- **Refused, never ignored.** An `after` that is not a whole number of 0 or more is `400 bad_request` (`Invalid after (received "<value>")`), and `after` with `offset` is `400 bad_request` (`after and offset do not go together`, hint `after continues from nextAfter; drop offset.`), and an `after` beyond the newest row is `400 bad_request` (`after <n> is past the newest row (<newest id>)`, with a hint to drop the kept value: ids only grow, so it comes from a recreated site), on every channel; over MCP the tool's schema refuses a fraction or text first (still refused, with the SDK's schema error).
- **CLI.** `femtocms activity --after <id>` prints the rows oldest first and, last, `Next: --after <n>`, with ` (more waiting: run it again now)` when `hasMore` is true; with nothing new, `(none)` and the `Next:` line. `--json` prints the answer.
- **MCP.** `list_activity` takes `after`, and the instructions tell the AI to pass the `nextAfter` it kept and keep the new one where it keeps its notes (never in a public place).
- **Docs:** "Checking for changes" and "How to look" in the [reference](docs/reference.md)'s Activity log (femtocms does not notify; an AI in a chat looks at the start of its work, an always-on program every few minutes; keep `nextAfter` with your other notes, never in a public place; `hasMore` means look again now), the CLI, HTTP API and MCP sections, the README command table, and `femtocms guide` (one line on `--after`).

## 0.37.1 (2026-12-22)

A speed fix for lists of files. No database change.

### Changed

- **Large entries no longer slow down lists of files.** The media list (and its count), the media of the trash list and a contributor's log page checked an entry over 200,000 characters against every file of its collection, one full read of the entry per file: on real D1, a 1.5 MB entry in a collection of about 240 files took a contributor's media list from about 45 ms to about 880 ms. Such an entry is now read in pieces of 200,000 characters that overlap by 13 (an id is 14), each split like a shorter entry, so it costs about what a short entry costs per character; entries of 200,000 characters or fewer are read as before. Measured locally with 240 files and a 1.5 MB entry: 341 ms to 14 ms, 732 to 514 rows read. The files a list opens are unchanged.
- **Rows read still grow with `m_` in the text.** Each `m_` in an entry of those collections (such as `item_name`) counts as one row read on such a list, because D1 counts the pieces' items as rows. An entry-to-media table would remove that and stays unbuilt; the cost is rows, not time.

## 0.37.0 (2026-12-21)

Fences inside a company. A collection can be closed to `"*"` (`restricted`), a contributor reads only the drafts it created, a private file opens only for someone who may read an entry holding it, and a key's own rights, drafts and log rows are no longer mixed up with everyone else's: a child key can take a narrower role table, a table of readers only can be invited, and everyone with a key reads the log rows about their own keys. A dogfood trial that ran one femtocms as the business tool of a company with four departments found no bug, but a model with no fence between departments, so one site can now serve a company where each department runs its own part. Database version 20.

### Action needed

- Run `femtocms upgrade` (database version 20). Collections start with `restricted: false`, and keys keep their rights.
- Contributors now read only the drafts they created (published entries as before). Where contributors reviewed each other's drafts, make the reviewer an editor in that collection. A contributor asking for another's draft gets `404`.
- Private files open only for someone who can read an entry holding them, an editor (or above) of the collection, or the uploader. A reader key no longer opens a file that only a draft holds, and an unheld private file with no uploader on record stays closed to everyone but editors. A site's server serving files of published entries is unaffected. Links already issued keep working until they end.
- `status=draft`, `pending` or `all` from a caller who reads no drafts is refused (`403`, or `401` without a key) instead of answering published entries. A script that sent `status=all` with a reader key drops it (or sends `status=published`).
- A write that adds a file private to the collection which the writer may not open is refused (`422`, `media not found (missing, in the trash, private to another collection, or a file you may not open)`, the text of a missing file, also per item in a batch and on a list item's path). A submitter may add only files it uploaded itself, besides public files.
- Refusals that count entries without naming them now say `an entry you cannot read` or `<N> entries you cannot read` (and `a field default you cannot read` or `<N> field defaults you cannot read`), where 0.36.0 said `an entry in another collection` or `<N> entries in other collections`. A script that matched that text should match `error.code`.
- Readers now get `200` from `GET /api/activity` (their own key and user rows), where they got `403`.
- Usage (`GET /api/usage`, `femtocms usage`, MCP `get_usage`) now counts only what the caller reads: drafts, revisions and trashed entries only where it reads them, and only the private files it may open. A script that needs the whole site's numbers uses a manager's or admin's key.
- Contributors and editors whose role comes from `"*"` no longer see the log rows of a collection deleted for good (the trash emptied). To keep a collection's history readable to someone after it is gone, name it in their table, or read the log as a manager or admin.
- CLI output: `keys list` shows `expired`; `media upload` of a private file (and `media replace` or `media copy --private` of one) no longer prints the signed link, which is `media url <id>`; `keys create --invite --json` gains `ticket`, the only place the ticket is printed as a field. Scripts that parsed the human output may need a look.

### Added

- **Restricted collections.** A collection definition takes `restricted` (boolean, default `false`; `collections create`, `collections update`, the HTTP API, MCP and the export). In a restricted collection a table's `"*"` gives no role: only a table that names it, a manager or an admin reaches it. The table is expanded when a request is authenticated, so lists, reads, `expand`, stats, balances, usage, private files, the trash list, the activity log, prune and refusals all follow with no branch of their own. It takes effect on the next request, so a new restricted collection has no open window, and one in the trash stays closed (its trash item, trashed entries and log rows) and comes back closed. Switching it answers with a warning that names the users who gain or lose access through `"*"` (at most 20 names, then `and <n> more`). A restricted public collection is still read by visitors (and by a `"*"` user, as a visitor), and written only by named users: a write by a `"*"` it does not reach answers as for an unknown collection name. `collections list` has a `restricted` column; a switch is logged as `collection.update`.
- **Hidden from those it does not reach.** A restricted collection that a caller's effective table gives no role in, and that neither the user's table nor the calling key's own table names, does not exist for that caller: `GET /api/collections` and `list_collections` leave it out, a read answers `Collection "<name>" not found`, the "Your roles" lines (refusal hints, MCP instructions, an invitation's `within yours (...)`) leave it out, and a write naming it (create, update, delete, publish, unpublish, request a review, batch, preview, revisions, a restore from the trash, an upload or a copy into its private files) answers exactly what an unknown collection name gets for that caller, a public restricted collection included (only its reads stay, as a visitor's). There is no restricted hint and no "none in hr-files". A name a table writes, even as `visitor`, is shown as written.
- **Child keys with a narrower table.** `keys create --child --roles <table>` (`POST /api/keys` and MCP `create_child_key` with `roles`) gives a child key a role table no wider than its parent's, for example `--roles reader` for a report script that must never write. It is checked against the parent at creation (`A child key gets no more than you have`, with the collections where it is wider, `"*"` against a visitor entry and restricted collections included), met with the user's table on each request (narrowing the user narrows the child, widening the user does not widen it), shown in `keys list` (`roles` column), `KeyInfo.roles`, the `key.create` detail and `GET /api/me` `keyRoles`. A child key whose effective table is empty reads as a visitor and cannot use `/mcp`, invite or make keys. The key's `"*"` is expanded before the meet, so a child key whose table is `{"*": "reader"}` does not reach a restricted collection even when the user's table names it: name it in the key's table to reach it. Only child keys take `roles`: a plain key or an invitation with `roles` is `422` with a hint. An invalid child table's hint lists only what a child key takes (reader, contributor, editor, visitor, no wider than yours). A child key with a table of its own never invites or manages people (`403` `A child key with its own roles never invites or manages people`, whatever its user may do); one without a table may still invite.
- **Reader invitations.** An admin invites a user whose table holds only readers (`keys create <name> --invite`; MCP `invite_user` keeps `roles`, the invitee's table). The note has no MCP connector line (a read key cannot use MCP) and says how a reader reads; the sign-in page of an MCP connector refuses the ticket without burning it and says to exchange it with `login` or `POST /api/keys/redeem`. A manager and a delegate still do not manage tables of readers only.
- **Own log rows.** `GET /api/activity` (and `activity`, MCP `list_activity`) show every caller with a key the rows about their own keys (`key.redeem`, `key.reuse`, `key.rotate`, `key.refuse`) and their own `user.*` rows (who added them, each change of their table); a delegate reads the `key.refuse` of their child key with `keyId`; an admin's child key reads the rows about the admin's own keys. A submitter still gets `403`.
- **CLI.** `keys list` shows `expired` for a key whose expiry has passed; `keys create --invite --json` answers `{ info, invitation, ticket }`; `keys create --child --roles`; `collections list` shows `restricted`; the `Invalid API key` hint of every command says to copy the whole key and ask for a new invitation if it was revoked.
- **MCP instructions** say what `restricted: true` does (admins), that a contributor reads published entries and the drafts it created, that publishing in a private collection releases the entry inside the company, and that a delegate's `"*"` and none entries count in the never-wider check.

### Changed

- **Database version 20.** Migration `0018_v20.sql` adds `collections.restricted` (`0`), `keys.roles` (`NULL`: the key has its user's rights) and a partial index over the names of restricted collections. No table is rebuilt, nothing is deleted and no data moves. Authenticating a request is still one statement (one subquery over the partial index, one more column), and an authenticated request reads at most one more row for each restricted collection.
- **A contributor reads only the drafts it created**, on every path: lists (`status=draft`, `pending` and `all` hold its own drafts), single reads, `expand`, embeds, stats, previews, revisions, request a review, batch, the trash list, usage and the activity log. Another's draft is `404`, as for a reader. A `unique` value or a slug held by an entry the caller cannot read gets the submitter's answer (`Use another value.`, `slug "<s>" is already in use in collection "<c>"`) with no holder named. A balance counts every line for everyone.
- **A private file** opens for a reader of a published, live entry that holds it, for a contributor also for its own drafts, for an editor of the collection, and for its uploader; a submitter opens none. A file held only by a revision or a trashed entry opens for editors and the uploader. The answer is the same on every path (media URL, `media get`, list, versions, trash list, copy, `media url`, an entry's `url`, `html=1` links), and a file the caller may not open answers exactly as a missing one. A preview opens its entry's files, and a signed link already made still opens.
- **A write adds a private file only if the writer may open it**, on every way an id enters data (fields, list items, Markdown links, batch, `PUT`, restoring a revision). Ids already stored stay, and a field `default` is exempt.
- **`status=draft`, `pending` or `all` from a caller who reads no drafts** is `403` (`401` without a key) on list and stats, in the CLI (`entries list`, `entries stats`) and in MCP (`list_entries`, `get_stats`). `status=published` passes, and a contributor's `status=draft` passes. A site embed never sends `status`.
- **Hints name the right actor and step.** `key_expired` says to ask whoever invited you or gave you the key (the delegate, a manager or an admin); the reader's staff hint says to ask a contributor or editor there, or whoever manages you; the media not-found hint says to ask someone who can open the file for a link; a permanent delete refused because only revisions or trashed entries mention the file says to move it to the trash; the submitter invitation refusal says a submitter gets a key (`keys create <name>`), not an invitation.
- **Usage counts only what the caller reads.** Where it is an editor or above, everything (as before); where it is a contributor, the published entries and its own drafts, their revisions and trashed ones; where it is a reader, the live published entries and no draft, revision or trashed entry (it lists none); a collection it does not read or that is hidden from it, nothing. Private files count only when the caller may open them (its uploads, or a file a live entry it reads holds), found on the scan usage already makes, so it costs no extra statement. Public media, unfinished uploads and the database size stay the whole site's; a manager's or an admin's numbers are unchanged.
- **Lists of files check the open rule once.** The media list (and its count), the media in the trash list and a contributor's log page read each entry of the collections that hold a file the caller may not otherwise open once per statement, and look each `m_` in it up as a media id, instead of scanning the collection's entries for every file they pass over; a reader's page of entries opens the files those entries hold without a scan. Measured locally for a contributor with 100 such files in a collection of 1,000 entries: a media list page read 100,236 rows before and 1,249 after; a 50-row log page 229,153 and 2,038. An entry over 200,000 characters is checked against each file of its collection instead.
- **A manager's refusal to change a reader** no longer calls every reader a service account: a table of readers only (a person who reads, such as an auditor, or a website's server) is invited and looked after only by an admin.
- **No "which the public cannot see" warning** when the written entry's own collection is `public: false`. Public collections keep it.
- **Never wider** compares `"*"` and visitor entries over both tables expanded, so a restricted collection counts as `visitor` unless a table names it (also for `widerInvitees`).
- **Export and import** carry `restricted` on each collection (a file from before 0.37.0 imports with `false`; a value that is not a boolean is `validation_failed` on `collections[<i>].restricted`). Child keys are not exported.
- **Docs:** the [reference](docs/reference.md) (Collections, Role table, Private files, Activity log, Your own keys, Delegated invites, the CLI, HTTP API and MCP sections), the README use-case table ("a department keeps its own collections closed", "an inbox that only HR reads") and `femtocms guide form` (a User-Agent line: Cloudflare may answer a default client signature with `403 error code: 1010`) follow. The reference now also says to trash ledger lines that net to zero pair by pair (the return first), and that a `datetime` field stores an instant (use a `text` field with `pattern` for a calendar date).

### Decisions

- **`restricted` defaults to `false`** (owner). Company-wide shared data (a staff directory, news) is also `public: false`, and a closed default would hide it from every `"*"` reader without a word. The admin instructions tell the AI to create a department's collection with `restricted: true`.
- **Managers and delegates do not manage tables of readers only** (owner). `restricted` removes the need (an auditor's `"*"` no longer reaches `hr-files`), and the service-account boundary stays simple.
- **The log shows the caller's own `user.*` rows** (owner), as well as the rows about their own keys. It shows nothing about anyone else.
- **A balance counts every line**, others' drafts included, for readers and contributors too (owner), so a total may not match the lines they can list. The balance is the number the rule protects.
- **Key tables only on child keys** (owner). A narrower person is a narrower user, and a narrower program is a child key of the person who runs it.
- **Restricted collections stay hidden from callers they do not reach** (owner, 12-21). Nothing tells such a caller the collection exists: no listing, no "Your roles" line, no restricted hint. Accepted residuals, listed in the reference: (a) a collection definition the caller can read may name a hidden collection as a reference field's target; (b) the never-wider check of delegated invites and child-key tables refuses a table that names a hidden collection (`Wider than yours in: hr-files ...`), because the bound must hold and the caller typed the name; (c) a reference value holding the id of an entry in a hidden collection, written into a field that targets another collection, is refused with `referenced entry belongs to "hr-files"` (it needs an id the caller already holds); (d) the rows about your own user keep the table as it was written, so a `user.update` row's `detail.roles` may name a collection you no longer reach.
- **`"*"` reads no log row of a collection that no longer exists** (owner, 12-21). A collection deleted for good leaves no row to say it was restricted, so a contributor or editor through `"*"` does not see the log rows of a collection that is neither live nor in the trash; a table that names the collection (the user's or the key's own) keeps what it gives there, and managers and admins see every row. Accepted: the history of an ordinary collection deleted for good also leaves the view of `"*"` editors and contributors. Rows about users, keys and the site, and media rows of public files, are unchanged. Cost: no new statement; one probe of the collections name index per log row with a collection that a `"*"` read walks (about 100 rows read for a 50-row page where 51 were read).
- **Managers and admins still reach a restricted collection.** `restricted` keeps a collection from a company-wide `"*"`, not from the people who run the site.
- **An unheld private file with no uploader on record stays closed to non-editors**, and a refused private file answers exactly as a missing one, so an id learned from elsewhere grants nothing.
- **Visitor entries naming a restricted collection are allowed**, because tables are never checked against collections (a name may come before its collection).
- **`roles` stays on MCP `invite_user`** (it is the invitee's table); `roles` is refused only on plain keys and invitations over the HTTP API and the CLI.
- **Entry-to-media table not built.** Opening one private file as a reader or contributor scans the collection's live entries until a match (about one row per entry). Lists of files make that check once per statement instead (about one row per entry of the collections involved, plus one lookup per `m_` in them), so no schema change was needed.
- **A write to a restricted public collection by a `"*"` it does not reach answers as for an unknown name** (owner decision: hide). Visitors, and that user as a visitor, still read it, so its existence is public; only writes and staff reads (revisions, previews) hide it.

## 0.36.1 (2026-12-21)

A wording patch: hints that named only an MCP tool now name the CLI command first, then the MCP tool, because the same hint reaches the CLI and HTTP users too. No database change.

### Changed

- **Hints name the CLI command, then the MCP tool.** "Call list_collections to see the existing collections." is now "See the existing collections with collections list, or list_collections over MCP." The same goes for the not-found hints for entries (`entries list <collection>`), media (`media list`, `trash list`), the trash (`trash list`), revisions (`entries revisions <collection> <id>`) and a form's `for` field (`collections get <name>`), and for the hints that sent a caller to restore from the trash (`trash restore <id>`), request a review (`entries request-review <collection> <id>`) or change a collection or an entry (`collections update`, `entries update`, `entries batch`). The meaning and any closing clause (such as "nothing was deleted") are unchanged, and a stray fragment in the unknown-form-field hint is now a sentence. Hint text is for people and AIs to read, not a stable interface: a script that matched on the old wording should match `error.code` instead. No action needed otherwise.

## 0.36.0 (2026-12-21)

Each user now has one role table, a role per collection plus `"*"` for every other collection, in place of the role and scope pair, and a user with the new invite permission (`canInvite`, a delegate) adds and manages their own people, never wider than themselves and one level deep. A person who edits their department's collections and reads the rest is one user, and a department head onboards their team without rights over everyone, a step toward one femtocms that a whole company uses with each department running its own part. Database version 19.

### Action needed

- Run femtocms upgrade (database version 19). Existing users move to role tables by themselves: a user without collections gets {"*": "<role>"}, a user limited to collections gets that role in each of them.
- CLI: users add and users update take --roles (news=editor,column=editor, or a bare role for every other collection); --role and --collections are refused with a hint. users set-role, users set-collections and users rename are removed: use users update <name> --roles ... / --name <new>.
- HTTP API: POST and PATCH /api/users take roles (a table such as {"*": "reader", "news": "editor"}) in place of role and collections, which are refused (422) with a hint. Users in answers and exports have roles, canInvite and invitedBy in place of role and collections.
- MCP: invite_user and update_user take roles in place of role and collections, which are refused with a hint. Clients read the new schema on connect.
- Usage: GET /api/usage, femtocms usage and MCP get_usage count entries, revisions and private files only in the collections the key reads. A script that needs the whole site's numbers uses a key whose table has "*" and no visitor entry (a manager's or admin's key does).

### Added

- **Role tables.** `roles` is `{ "<collection>": role, "*": role }`. A specific entry wins over `"*"`, upward or downward (`{"*": "reader", "news": "editor"}`, `{"*": "editor", "payroll": "reader"}`), and `visitor` takes one collection out of a `"*"` of reader or above (`{"*": "reader", "payroll": "visitor"}`), collections made later included. A manager or admin is exactly `{"*": "manager"}` or `{"*": "admin"}`; a submitter names its collections only. An invalid table is `422 validation_failed` with each issue on `roles.<key>`. Where the table gives no role, a write is `403` `This key has no role in "<collection>"`, and a refusal inside a collection starts its hint with `Your role in "<collection>" is <role>.` when the table has more than one entry. The strongest role of the table decides what names no collection (`/mcp`, child keys, being invited, the media list, the log's view).
- **Delegated invites.** A manager or admin gives `canInvite` (`--can-invite` / `--no-can-invite`, HTTP and MCP `canInvite`) to a contributor or editor. The delegate adds, changes, removes and restores the users they invite (`invitedBy` names the delegate), invites them (invitations only, never plain keys), lists them and lists and revokes their keys; every table they give is at most their own in each collection and in `"*"` (`A user you invite gets no more than you have`, with the keys where it is wider). An invitee can never hold `canInvite`; a delegate's writes are guarded against the delegate changing meanwhile.
- **Independent invitees.** An admin's own key clears `invitedBy` (`users update <name> --independent`, `{"invitedBy": null}`, MCP `update_user`), alone or with `canInvite` in the same call; the user then leaves the delegate's reach and may become a delegate.
- **`widerInvitees`.** A change that narrows a delegate answers the names of the invitees now wider than them, in the answer (`users update` prints `Now wider than <name>: ...`) and in the `user.update` row; nobody is narrowed by it.
- **A delegate's log view:** while they hold `canInvite`, the `user.*` and `key.*` rows of their invitees (a `key.reuse` included), without `keyId` or `connection`.
- `users update <name> [--roles] [--can-invite | --no-can-invite] [--independent] [--name]`, and `users list` columns roles (short form), invites and invited by.
- MCP sessions pinned for an editor in one collection who reads the rest, and for a delegate.

### Changed

- **Database version 19.** Migration `0017_v19.sql` rebuilds `users` with `roles` (canonical JSON: `"*"` first, then names sorted), `can_invite` and `invited_by`, maps each role and scope as above, keeps rowids and keys, and deletes nothing. Authenticating a request still reads one statement, and no request reads more of D1.
- **Who manages whom.** A manager's reach is `{"*": "manager"}` or a table of reader, contributor, editor and visitor entries with at least one contributor or editor (a person's reader entries beside their work are in reach; a table of readers only is a service account for an admin). A delegate's reach is the users they invited.
- **Media rights** follow the table: editor rights on public media need `"*": editor` (or a manager or admin), and any other table with a contributor or editor entry has a contributor's there; a private file follows the role in its collection. Prune moves only files private to the collections where the caller is an editor. Refusals say `with "*": editor` where they said "without a scope".
- **The activity log's staff view** holds the rows of collections where the caller is a contributor or editor (not those where they only read), plus public media rows; a manager hides the key rows of users outside a manager's reach by their current tables.
- **Usage** (`GET /api/usage`, `femtocms usage`, MCP `get_usage`) counts entries, drafts, trashed entries, revisions and private files only in the collections the caller reads, so `{"news": "editor"}` or `{"*": "editor", "payroll": "visitor"}` no longer sees the rest; public media, unfinished uploads and the database size stay the whole site's. A table with `"*"` and no `visitor` entry, a manager and an admin get the same numbers as before.
- **`GET /api/me`** answers `{ user: { id, name, roles, canInvite, role } }`, `role` being the strongest role.
- **MCP:** the tool list follows the caller's rights (strongest role, editor rights on public media, people: all, invitees or none), and the `tools/list` cache is keyed by those rights and the plan's caps; the instructions name the table (`Your roles: editor in news; reader in every other collection.`); `update_user` takes `canInvite` and `invitedBy: null`; a delegate gets the people tools for their invitees.
- **Export and import** carry `roles`, `canInvite` and `invitedBy`; a file from 0.35.x (`role` and `collections`) imports mapped as the migration maps it, and a table is stored canonically whatever order the file gives. Import refuses both shapes in one user, `invitedBy` naming no user of the file or the user itself, and `invitedBy` with `canInvite: true`.
- `login` prints the table (`Logged in as hanako (editor in news)`); the invitation note names it (`as hana (editor in news)`, with the line of the strongest role); `femtocms php`'s render user is `{"*": "reader"}`; the form guides use `--roles inquiries=submitter` and `--roles reservations=reader`.
- [Reference](docs/reference.md): "Scope" is replaced by "Role table: a role per collection", with a new "Delegated invites" section; the users, activity log, media, CLI, HTTP API, MCP, export and database version sections follow. The README gains "a department runs its own part".

### Removed

- `users set-role`, `users set-collections`, `users rename`, and the `--role` and `--collections` options (refused with a hint naming `--roles` and `users update`).
- `role` and `collections` in HTTP user bodies and MCP `invite_user` / `update_user` (refused with the hint), and in user answers and exports.
- Internal: `core/scope.ts`, `checkedRole`, `checkedCollections`, `assertScopeFitsRole`, `SCOPED_ROLES`, `MANAGER_ROLES`, `canManageRole`.

### Decisions

- **One JSON column, not a side table.** The authentication statement already reads the user's row, so the table comes with it at no extra read, and a change stays one guarded `UPDATE`.
- **manager and admin stay site-wide**, and `submitter` stays a form's service user that never mixes with reads: a public key must never read.
- **Never wider than the creator, one level deep**, as for child keys. A narrowed delegate's invitees are named, never narrowed silently; an admin decides.
- **The MCP tool list follows the strongest role**, and calls are refused per collection, so a site has a handful of tool lists and the refusals stay exact.

## 0.35.0 (2026-12-21)

An internal reorganization: the largest files of the Worker, the MCP server and the CLI are split by job, rules that were written out in several places are written once, and the tests share their fixtures. Nothing a caller sees changes, except the removals listed below, which drop code kept for releases older than 0.21.0 and 0.6. Database version 18.

### Action needed

- Run femtocms upgrade (database version 18). A site still on a femtocms older than 0.14.0 upgrades to 0.34.1 first (npx femtocms@0.34.1 upgrade), then to this version: a file uploaded while the upgrade runs would otherwise be left without its version row, and this version answers such a file as missing.
- Update every femtocms CLI older than 0.21.0 that still works with a site (npx femtocms@latest). Its media upload and media prune now get the answer any unknown query name or property gets, without the hint to update the CLI.
- Scripts that still send DELETE /api/media/<id> (removed in 0.21.0) now get 404 Collection "media" not found: send POST /api/media/delete with {"ids": ["<id>"]} (MCP delete_media with ids).
- A project folder first used with femtocms older than 0.6 may still hold .femtocms/wrangler.json. dev no longer deletes it: delete it yourself (nothing reads it).

### Removed

- **The fallback for media without a version row.** A Worker older than 0.14.0 that kept running between the schema 6 migration and the new deploy could write a media item without a row in `media_versions`; every replace, restore, version list, file request and `usage` read such an item from its media row. Database version 18 writes those rows (version 1, the object at `media/<id>`, the item's file details, no uploader), so the fallback is gone. A media row without version rows now answers `404`.
- **The hints for a CLI older than 0.21.0.** `POST /api/media/prune` with `ignoreTrashed`, and `GET /api/media` with `md5` or `size`, no longer add "sent by a femtocms CLI older than 0.21.0: update it". They get the plain `422` unknown property or `400` unknown query parameter.
- **The guard for the removed `DELETE /api/media/<id>`.** It answered `404` with a hint naming `POST /api/media/delete`; it now answers as any missing collection does (`404`, `Collection "media" not found`).
- **`dev` deleting `.femtocms/wrangler.json`**, a file femtocms wrote before 0.6.

### Changed

- **Database version 18.** Migration `0016_v18.sql` gives every media item without a version row its version 1 and deletes nothing.
- **MCP texts are pinned per session.** `worker/test/mcp-snapshots.test.ts` keeps the instructions and the `tools/list` answer of an admin (root key, child key, Workers Paid), a manager, an editor and a contributor (each with and without a scope) as files under `worker/test/__snapshots__`, byte for byte; the tests that copied tool descriptions word for word are gone.
- [Reference](docs/reference.md): each rule is explained in one place and linked from the others (Workers plan row costs, number format placement, Security notes, the ledger import rule, the submitter role change and its `GET /api/me`, the child-key definition, "Who does what", which stays in the README). The database version section names version 18.
- Internal, for anyone reading the code (no behavior change):
  - Worker core: every role and key gate is in `core/access.ts`. `core/keys.ts` is split into `keys.ts`, `key-auth.ts` (authentication on every request) and `invitations.ts` (was `invite.ts`, with redeeming). `core/trash.ts` keeps entry and collection trash; media removal and the session cleanup are in `media-delete.ts`, multipart sessions in `media-sessions.ts`, and `replaceMedia` and `submitterUpload` in `media-upload.ts`. `serveMedia` moved to `http/media-serve.ts`, so `core/` imports nothing from `http/`, and the media modules no longer import each other in a circle. Shared helpers replace repeated code: `d1ErrorText` and `isUniqueViolation`, `logAsKey`, `assertOptionalBoolean`, `guardRefusal`, `cleanFile`, `requireTransferCaller`, `authRequired`, `mcpRefusal`.
  - MCP: the instructions are in `mcp/instructions.ts`; `registerWrite` counts each write tool's write; the shared argument schemas are defined once. `core/preview-hint.ts` holds the preview hint for the Worker and the CLI.
  - CLI: `commands/shared.ts` holds the plumbing of every command file; `admin.ts` is split into `keys.ts` and `transfer.ts`, `content.ts` into `entries.ts` and `media.ts`, and `deploy.ts` into `deploy/dev.ts`, `deploy/production.ts` and `deploy/run-deploy.ts` (was `commands/deploy-local.ts`); `output.ts` holds the list helpers.
  - Render: `core.js` builds the preview-token query (`requestSearch(req, offset, preview)`) and holds the found rule (`entryFound`, `isEntryBody`) and `RENDERED_ATTR` that `embed.js` and the server pass both used; `femtocms/render` reuses the Worker's canonical URL builder. `embed.js` is 31 bytes larger.
  - Tests: `worker/test/fixtures/http.ts` (`OWNER_KEY`, `withOwner`, `api`, `json`) and `fixtures/mcp.ts` (`connect`, `call`, `errorOf`, `appKey`) replace the copies in 37 test files.

### Decisions

- **No folder re-layout by api, data, schema, role and log.** The folders already separate the channels (`http/`, `mcp/`, `oauth/`, `site/`, the CLI) from the one rule set in `core/`, which is what keeps the channels in agreement. Regrouping `core/` by concern would move nearly every file and import for no change in behavior and make the history harder to follow; splitting the largest files by job gave the readability without it.
- **The refusal of a `.yaml` collection definition stays.** It costs four lines and tells anyone who used YAML before 0.30.0 what to do, where a plain JSON error would not.
- **Compatibility code that protects data stays:** the CLI's check that revokes at once a key that a Worker older than 0.32.0 made without its `--ip`/`--host` rule, and the local runner's paths for databases from before 0.6.

## 0.34.1 (2026-12-21)

Fixes from an audit of the three channels against the one rule set. HTTP bodies now refuse what they do not take, as entry bodies and MCP tools already did, and a few places where MCP and HTTP answered the same request differently now agree. No database change.

### Action needed

- HTTP clients that send a property a body does not take, to POST or PATCH /api/users, the JSON form of POST /api/media or /api/media/:id/replace, POST /api/media/uploads, POST /api/media/delete, PUT /api/webhook, POST /api/import, POST /api/<collection>/<id>/preview or POST /api/render, now get 422 validation_failed naming it instead of having it ignored; a JSON upload with both url and base64 is refused (400), and base64 without filename is 400 bad_request (it was 422). Remove the extra property (new and for go in the query). The femtocms CLI and femtocms.php send none.
- A replace no longer takes alt in any form: ?alt= on a raw POST /api/media/:id/replace, alt in its JSON body, and alt beside replace in POST /api/media/uploads are refused (a replace always kept the item's alt); change alt with PATCH /api/media/<id>. mimeType sent with url (the HTTP JSON upload, MCP upload_media and replace_media) is refused too (a URL import takes the response's type): leave it out. The femtocms CLI sends neither.

### Fixed

- **Every HTTP JSON body refuses an unknown property.** Nine routes built their input from the properties they knew and dropped the rest, so a misspelled `collections` (`colections`) on `POST /api/users` made a user with the whole site in reach. `POST`/`PATCH /api/users`, the JSON form of `POST /api/media` and `/api/media/:id/replace`, `POST /api/media/uploads`, `POST /api/media/delete`, `PUT /api/webhook`, `POST /api/import`, `POST /api/<collection>/<id>/preview` and `POST /api/render` (inside `route` too) now answer `422 validation_failed` with one `unknown property` issue per name, and change nothing. The users and webhook routes check the caller's role before the body, so a caller who may not still gets `403`; an import refused this way removes the files sent ahead of it, as on any other refusal.
- **`POST /api/render` keeps every key femtocms.php ever sent.** Every released femtocms.php (0.10.0 on) sends only `html`, `url`, `route` (`{ key }` or `{ collection, key }`) and `preview`, so PHP copies left on servers by older versions keep working.
- **`alt` on a replace is refused in every form.** A replace keeps the item's alt, but `?alt=` on a raw `POST /api/media/:id/replace`, `alt` in its JSON body and `alt` beside `replace` in `POST /api/media/uploads` were taken and ignored. They are now refused (`400` `alt cannot be set on a replace`; `422` for the JSON body), all with the hint to change it with `PATCH /api/media/<id>`, MCP `update_media` or `media update --alt`.
- **One upload source rule on HTTP and MCP.** A JSON upload or replace with both `url` and `base64` used `url` and dropped `base64`; it is now `400` `Pass only one of url and base64`, and `base64` without `filename` is `400 bad_request` `filename is required when base64 is used`, as on MCP. `mimeType` with `url`, which neither channel used (a URL import takes the response's `Content-Type`, or the filename), is `400` `mimeType is for base64 only` on HTTP and on MCP `upload_media` and `replace_media`.
- **The preview route checks the scope before the role**, in the core's order: a reader or submitter outside its scope now hears `This key works only in …`, as from the core and MCP.
- **MCP `create_entry` counts a write before refusing it for the scope.** A write the limits let through counts even if it then fails (0.25.1); `create_entry` checked the scope first, so an out-of-scope create over MCP used no write of a key with limits while the same `POST /api/<collection>` did.
- **MCP `get_balance` with `group: ""` is refused** (`bad_request`, `group cannot be empty`) instead of answering a sum of 0 for a group named "", as `filter[<by>]=` is `400` over HTTP.
- **`femtocms webhook` and `femtocms php` accept a production profile named `local`.** They tested the profile's name instead of whether it is the dev site, so a site deployed with `deploy --name local` was refused as local.
- Tests: the write-limit tests pin the clock, so a UTC minute boundary between two counted writes can no longer fail them.

### Docs

- [Reference](docs/reference.md): the `users add` row no longer says every `keys` command needs a manager or admin key (your own keys are open to every role but a submitter); `-m` is on every write command (the list had left out `keys update` and `keys rotate`); "connection key" is now app key or child key; `POST /api/render` answers `301` with `X-Femtocms-Redirect: 1` for a former slug; `unpublishAt` is among the built-in template names; moving to another account no longer mentions `claude mcp add`; the HTTP bodies above are listed with their properties.
- MCP: `get_entry` names `unpublishAt` in its result, `list_revisions` names `message`, `get_revision` names `message` and `unpublishAt`.

## 0.34.0 (2026-12-21)

What a caller may do now depends only on its role and its key, never on the channel. Until now an admin was capped at a manager's reach for people and the activity log only over MCP. That cap now follows the key instead: a child key (an app's key from an MCP sign-in page, or one made with `keys create --child`) reaches at most what a manager reaches for people, other people's keys, the webhook and the activity log, over the CLI, the HTTP API and MCP alike. A root key acts per its role everywhere, so an admin's own key sent as a header to `/mcp` is a full admin. No database change.

### Action needed

- Scripts that use an admin's child key (an app key, or one made with keys create --child) over the HTTP API for other people's keys, the webhook, export or import, admin, reader or submitter users, or admins' rows in the activity log must use the root key now; a manager's child key no longer lists, revokes or makes other people's keys either (invitations still work).
- An admin's own key sent as a header to /mcp (an MCP client set up with the owner key, for one) now reaches admins, readers and submitters with invite_user, update_user and remove_user, and sees everything in list_activity. Give an AI that should not have that an app key (connect through the sign-in page) or a child key (femtocms keys create --child).

### Changed

- **`dev` and `deploy` no longer print a `claude mcp add` line.** An AI with a terminal (Claude Code, Codex, Cursor, ...) runs `femtocms` commands in the folder, which already hold the key; the line wrote the owner key into the AI's MCP settings as a second copy. They print instead that terminal AIs use the CLI, next to the MCP URL and the claude.ai / ChatGPT connector line. A client that still wants `/mcp` with a header key sends `Authorization: Bearer <key>` as before.
- **A child key reaches at most what a manager reaches, on every channel.** On a child key an admin adds, changes, removes and invites only managers, editors and contributors and gives only those roles (`403` `A child key reaches only managers, editors and contributors` / `A child key gives only the roles manager, editor and contributor`), and reads the activity log as a manager (admins', readers' and submitters' keys and connections hidden). This applies to `/api/users…`, `/api/activity`, and MCP `invite_user`, `update_user`, `remove_user` and `list_activity` alike.
- **A child key manages no keys but invitations, and never invites its own user.** `GET /api/keys`, `DELETE /api/keys/:id` and `PATCH /api/keys/:id` from a manager's or admin's child key, and `POST /api/users/:user/keys` without `invitation`, are `403` `A child key cannot manage keys` (the 0.33.0 text for own keys, with a hint that now covers both). `POST /api/users/:user/keys` with `invitation: true` and MCP `invite_user` still work within a manager's reach, except for the caller's own user (`403` too: the invitation would become a root key of that user in the app's hands, and `replace` would lock the person out). Import file uploads (`PUT /api/media/:id`, an `importId` upload session) are refused to a child key like import itself.
- **The webhook, export and import need an admin's root key.** A child key gets `403` `A child key cannot use the rebuild webhook` or `A child key cannot export or import`; a manager's child key on the webhook hears what a manager hears.
- **A root key acts per its role over MCP too.** An admin's header key reaches admins with the people tools and sees every row of `list_activity`.
- MCP texts: the people tools and `list_activity` say how far a manager and a child key reach; an admin session on a child key gets one line saying it reaches at most what a manager reaches; every admin hears that other people's keys and the webhook have no MCP tools. The tool list is the same for a root and a child key of one role. Every "over MCP an admin…" wording is gone from the instructions, the tools and the reference.
- Internal: `ctx.viaMcp` is removed; `isChildKey(ctx)` and `requireKeyManager(ctx)` decide.

### Decisions

- **The cap follows the key, not the channel.** The cap protected chat sessions, and every app connected through a sign-in page holds a child key, so moving it to the key keeps that protection and makes the same key give the same answers on every channel.
- **Child keys never manage other people's keys, a manager's child key included.** 0.33.0 already refused child keys every own-key operation; one sentence now holds: a child key manages no keys but invitations. A script on a manager's child key that lists or revokes others' keys must use the root key.
- **Invitations for other people stay open to a child key**, `replace: true` included: inviting is a people action, and `invite_user` from an MCP sign-in session is the main way an AI onboards someone. An app that redeems an invitation itself holds a root key of at most a manager's reach, as in 0.33.0; the bound is the reach, never an admin's.
- **Export and import are refused to a child key**, since an export lists every user and key hash and an import makes users and keys: leaving them open would let an admin's child key make an admin.
- **Collections and reset are not part of the cap**: they are the shape of the site, not people or keys, and an admin's app key keeps the collection tools.
- **No new MCP tools.** Other people's keys, the webhook, export and import stay off MCP: a missing tool, not a different permission. Readers and submitters still get `403` on `/mcp`, which has no tools for them.
- **MCP is for AIs without a terminal.** The CLI, the HTTP API and MCP follow one rule set, so MCP gives a terminal AI nothing the CLI lacks; claude.ai, ChatGPT and other chat apps connect through the sign-in page.

## 0.33.0 (2026-12-20)

An invitation no longer holds a key: it holds a one-time ticket that the person exchanges once for their own key, so a note that sits in a mailbox or a chat is worth nothing after its first use, and a key is never sent to anyone. Everyone but a submitter can now manage their own keys, which used to need a manager or admin: rotate a key, make child keys for apps, and list and revoke their own. The CLI, the HTTP API and MCP share the same rules and the same answers, and MCP gets four tools for it. Database version 17.

### Action needed

- Run femtocms upgrade (database version 17), and upgrade the CLI with the Worker: an older CLI's keys create --invite still prints a note with a working key.
- Invitation notes sent before 0.33.0 hold working keys. Where one may still sit in a mailbox or chat, revoke that key (femtocms keys list <user>, then femtocms keys revoke <id>) and invite the person again: a new invitation works once, within 7 days.
- Invitations now hold a one-time ticket (fcmsi_...), not a key. Scripts that read a key out of an invitation note, or out of POST /api/users/<user>/keys with invitation, must exchange the ticket first (POST /api/keys/redeem).
- The MCP sign-in page now refuses child keys: paste your own key (pasting an app's key made another app key).
- KeyInfo.where of a child key is now its own rule (null when it only follows its parent's; it showed the parent's), and GET /api/keys and DELETE /api/keys/:id now answer readers, contributors and editors with their own keys instead of 403. Check scripts that read either.

### Changed

- **Invitations are tickets.** `keys create <user> --invite`, `POST /api/users/<user>/keys` with `"invitation": true` and MCP `invite_user` make a pending key row with a ticket (`fcmsi_` and 32 letters and digits, valid 7 days, or until the key's own expiry when that is sooner) and answer `{ invitation, info }`, never a key. The note says how to exchange it (an MCP connector's sign-in page, `npx femtocms login --url <site> --key <ticket>`, or `POST /api/keys/redeem`) and where keys belong. The owner cannot be invited. A ticket sent as a key is `401` (`This is an invitation, not a key`) on `/api` and `/mcp`, and a missing file on `/media`; no key is looked up for it.
- **The MCP sign-in page takes an invitation** and shows the new key once (no-store), then Continue gives the app a key of its own; it refuses a child key (an app's key), and the code is always tied to the key you pasted. The field is labelled `femtocms key or invitation`.
- **`GET /api/keys` and `DELETE /api/keys/:id`** answer everyone but a submitter with their own keys (a manager or admin still sees and revokes everyone in reach); another user's key is `404`, and `?user=` for another user is `403`. For anyone but a manager or admin this needs a root key: a child key is `403`.
- **`KeyInfo.where` is each key's own stored rule.** An app key (OAuth) shows `null` and follows its parent's rule; an own child key may have its own narrower rule and is held to both. `KeyInfo` also has `invitation`.
- **`keys list`** has the `state` values `invited` and `invite expired`, and the `where` column shows ` +parent` on a child that has a rule of its own.
- **`keys create`** takes `[user]` (with `--child`, no user). **`femtocms login --key`** takes a ticket as well as a key.
- **The MCP instructions** of every role carry a `Keys:` note (where keys live), and `invite_user` and the people note describe invitations, not keys.

### Added

- **`femtocms keys rotate`** and **`POST /api/keys/rotate`**: the key you use gets a new secret in place (the same id, label, expiry, limits, rule, counters and children); the old one stops at once. `--revoke-children` (`revokeChildren: true`) revokes its children in the same step: use it when the key may have leaked. A rotation also cancels the sign-ins (OAuth codes) the old key started in the last minute. The CLI saves the new key in the profile and never prints it, and refuses a key from `FEMTOCMS_KEY` and the local site.
- **`femtocms keys create --child --label <app>`** and **`POST /api/keys`**: a child key of your own key for one app. It shares your key's write limits, ends no later than your key, may carry a narrower where rule of its own, and is revoked with your key or alone. A reader cannot make one.
- **`POST /api/keys/redeem`**: exchanges an invitation (`{ "invitation": "fcmsi_..." }`, no `Authorization` header) once and answers `201 { key, info }`. A second exchange is `409` and a `key.reuse` row, at most one an hour per key; nothing is revoked. `femtocms login --key fcmsi_...` exchanges, saves the key in the profile and prints only its first characters.
- **MCP `rotate_key`, `create_child_key`, `list_keys` and `revoke_key`**, on the caller's own keys only, for every role; they refuse a session connected through a sign-in page (it holds a child key), exactly as over the HTTP API.
- **Activity `key.redeem`, `key.reuse` and `key.rotate`**, with the key rows' usual visibility.
- **Migration `0015_v17.sql`:** `ticket_hash` and `ticket_until` on `keys`, and a unique index on `ticket_hash`.
- The reference has [Your own keys](docs/reference.md#your-own-keys) and [Where keys live](docs/reference.md#where-keys-live).

### Decisions

- **A pending row, not a table.** An invitation is a key row that cannot authenticate yet: it lists, revokes, expires, follows `users remove` and counts as an active key everywhere else without a second code path. Unused invitations are not exported.
- **In-place swaps.** Exchange and rotation replace the row's secret and keep its id, so the activity log, the children and the counters stay.
- **Tickets have their own prefix** (`fcmsi_`), so a ticket never matches a key and can never authenticate, even by mistake.
- **A reused ticket is logged, not revoked.** A person who ran `login` and then pasted the ticket on a sign-in page would otherwise kill their own key. The hint names the key, and a manager sees `key.reuse`.
- **Child keys share the parent's limits** (no counters of their own), end no later than the parent, and are held to the parent's live rule and their own. `expiresAt` left out or `null` copies the parent's.
- **Children are kept on rotation** unless asked: most keys have none worth losing, and a leak is the case for `--revoke-children`.
- **Only root keys manage own keys.** A child key, an app's key included, cannot rotate or make keys, and cannot list or revoke any (but over HTTP a manager's or admin's app key keeps everyone in reach), so an app can never reach past itself. A key with limits or an expiry may, because none of it can widen anything.
- **One rule set for the CLI, the HTTP API and MCP**, through the same core functions. MCP has no exchange tool, since any AI can call the HTTP route, and none for other people's keys.
- **Child keys and pending invitations are not exported.**

## 0.32.1 (2026-12-20)

### Changed

- **MCP `tools/list` uses less CPU.** The Worker keeps each tool list it has answered, one per role, collection limit and plan, and serves it again instead of converting every tool's schema on each call. The answer is the same, byte for byte. No action needed.

## 0.32.0 (2026-12-20)

A key can say where it may be used from, and the CLI can send extra headers, such as a Cloudflare Access service token. A key may carry a where rule, IP ranges and host names, that the server checks on every use: a fixed-IP server, an office, or an admin hostname behind a gate such as Cloudflare Access. The CLI's profiles take headers (`login --header`, `FEMTOCMS_HEADERS`) that it sends on every request to the site. The database version goes from 15 to 16. `femtocms/render` does not change.

### Changed

- **`deploy` keeps what you logged in with.** The saved profile's `url` stays when it is not on `workers.dev` and `GET /api` there answers as this Worker (a custom URL, an admin hostname behind Access; a login to another site never lends its URL or key), and its `headers` always stay; a `workers.dev` URL is refreshed from the deploy output as before. The saved key is checked at that URL with those headers. When the site refuses the key's place (`403 key_where`), `deploy` stops (the Worker is deployed) instead of registering another owner key, and says how to go on. `upgrade` waits for the new Worker at its `workers.dev` address, which needs no headers.
- **The key routes refuse properties they do not take.** `POST /api/users/:user/keys` takes `replace`, `label`, `expiresAt`, `limits` and `where`; anything else is `422 validation_failed`, one issue per name, and no key is made (it ignored them).
- **The owner-key message names all three actions:** `Only the owner can create, change or revoke the owner's keys`. The refusal of a key with write limits or an expiry now says `This key cannot create or change keys` (it also guards `PATCH /api/keys/:id`).
- **`keys list`** has the columns `where` and `refused` before `state`.

### Added

- **Where rules.** `keys create <user> --ip <range> --host <name>` (each repeatable, up to 20), `where` on `POST /api/users/:user/keys` and on MCP `invite_user`: `{ "ip": ["203.0.113.0/24"], "host": ["admin.example.com"] }`. IPv4 and IPv6 ranges are read from `CF-Connecting-IP`, host names from the request's URL. Every kind a rule has must match and any value within a kind is enough; a request with no usable IP is refused by an IP rule. A refused request is `403 key_where` (`This API key cannot be used from here`) whose hint shows only the caller's own IP and host and the kinds of the rule; it is checked before the message check and before the write limits, so it counts no write and records no use of the key. Over `/media` a private file answers `404`, as for any key that cannot open it, and the OAuth page shows an error. A connection key follows its parent's rule at every request.
- **Changing a rule.** `femtocms keys update <id> --ip ... --host ...` or `--anywhere`, and `PATCH /api/keys/:id` with `{ "where": {...} | null }`: the rule given replaces the old one. A key with a rule may make keys, but only with the same rule or a narrower one, and a change that would shut out the request being made is refused.
- **Seeing refusals.** `keys list` shows `where` and `refused`, `KeyInfo` has `where` and `refusedAt`, and the activity log has `key.update` (a rule changed) and `key.refuse` (a key used from the wrong place, at most one row an hour per key).
- **Export and import carry a key's rule.** A file from before 0.32.0 imports its keys as usable from anywhere. A key with a rule imports only keys limited to the same places or fewer.
- **Profile headers.** `femtocms login --header "Name: value"` (repeatable) and the environment variable `FEMTOCMS_HEADERS` (a JSON object, read with `FEMTOCMS_URL` and `FEMTOCMS_KEY`) are sent on every CLI request to the profile's site and on a file download from the same site, never to another address. Only the names are ever printed. `Authorization` and the headers femtocms sets itself are refused. With headers, the CLI does not follow a redirect: a `3xx` is an error with a hint. Logging in again under the name of a deployed profile keeps its Cloudflare details only when the new URL names the same Worker.
- **`femtocms deploy --new-owner-key`** registers a new owner key (with no rule) without checking the saved one, such as when that key cannot be used from where you are.
- **Migration `0014_v16.sql`:** `where_rule` and `refused_at` on `keys`.

### Decisions

- **IP and host only.** The two things a request reliably shows are where Cloudflare saw it come from and the host it came to. There is no `CF-Worker` kind: a rule on the calling Worker's zone belongs in a WAF custom rule (`cf.worker.upstream_zone`) in front of a custom domain, and the reference says so in one line. A range that holds the address every Worker calls from (`2a06:98c0:3600::103`) is refused, because it would let all of them in.
- **Keys stay in `Authorization: Bearer`.** There is no second header for a key. Access paths use service-token headers, which the CLI now sends beside the key, and an app that cannot add headers cannot pass Access anyway, so a second header for the key would help no one. For such apps the answer is a key without a host rule, limited by expiry, scope and write limits.
- **Mistaken input is refused, never dropped.** A range with bits set after the prefix, `/0`, a duplicate, a host with a scheme or a port, and an IP in `host` are each an issue that says what to write instead. A missing or unreadable IP header fails an IP rule closed, and `CF-Connecting-IPv6` is never read (a client can send it).
- **The hint never shows what is allowed.** A refused caller learns its own IP and host and the kinds the rule has, not the values, so a stolen key does not tell where it works.
- **Never wider than the key that makes it.** A key with a rule can create keys, which a key with limits or an expiry cannot, because the rule can only be passed on as it is or narrower. A wider rule, or none, is refused, never narrowed on the way.
- **Children follow their parent live.** A connection key stores no rule and reads its parent's at each request, so changing the parent frees or fences every connected app at once.
- **Refusals are logged at most once an hour per key.** `refusedAt` and one `key.refuse` row, written without delaying the request and skipped while the last record is under an hour old, so a bot cannot turn refusals into write load or fill the log.
- **Owner keys may be fenced.** The way back in is `femtocms deploy --new-owner-key`, which works through your Cloudflare account, not through a key.
- **Headers go only to the profile's own site, and a redirect is not followed with them.** `fetch` drops `Authorization` on another origin but would carry a custom header there, so an Access login redirect would send the service token to Access's login page.
- **Gates are the builder's.** femtocms neither sets up nor verifies a gate such as Cloudflare Access; the CLI only sends the headers you save. Access's device-flow login is out of scope.
- **`login` refuses `http://` except for a local site** (`127.0.0.1`, `localhost`): `workers.dev` answers plain http without redirecting, so the key and any profile headers went in cleartext.
- **The local site can be told any IP.** A rule works on `femtocms dev`, but the local server believes a client's `CF-Connecting-IP`; a rule is real only on Cloudflare. The reference says so.

### Action needed

- Run femtocms upgrade (database version 16), and upgrade the CLI and the Worker together: an older Worker ignores where and makes keys without the rule (a 0.32.0 CLI revokes such a key at once and stops).
- POST /api/users/<user>/keys now refuses properties it does not take (422 validation_failed naming each one). Check scripts that create keys over the HTTP API.
- Changes to a key's rule (key.update) and uses of a key from a place its rule does not allow (key.refuse, at most one row an hour per key) are now in the activity log: scripts that count log rows by action will see them.
- femtocms deploy now keeps a profile's custom URL and headers, and stops instead of registering another owner key when the saved key cannot be used from here (key_where); pass --new-owner-key to register one.

Run `femtocms upgrade`: the database version goes from 15 to 16.

## 0.31.0 (2026-12-20)

The activity log opens to the people who write, and every write can say why. Contributors and editors read the log of the collections they may read, and a write carries a message, the reason in one line, like a git commit message: `-m` on the CLI, the `Femtocms-Message` header over the HTTP API, `message` on every MCP write tool. People and other AIs read it in `femtocms activity` and in an entry's revisions before they change what someone else worked on. The database version goes from 14 to 15. `femtocms/render` does not change.

### Changed

- **The activity log opens by role.** A visitor gets `401`, a reader and a submitter `403`. A contributor or an editor reads the rows about entries, collections and media in their scope (the whole site without a scope) and about public files, with `keyId` and `connection` as `null`, and never a user, key, webhook or site row. A manager and an admin read what they read before. A filter outside a caller's rows gives an empty page, never a `403`. `GET /api/activity` with an empty `collection` is `400` (`Invalid collection (received "")`). MCP `list_activity` is registered for every staff role (it was a manager's tool), and the instructions of every staff role say so.
- **Media rows record their file's collection.** Rows of `media.copy`, `media.update`, `media.replace`, `media.restore_version`, `media.trash`, `media.restore`, `media.delete` and `trash.empty` used to leave `collection` empty, so `collection=news` found no media rows. They hold the file's collection now (`null` for a public file). The upgrade fills the rows already written from the files still stored; a row whose file was already gone shows `collection: null` and only managers and admins see it.
- **An activity row has `message`** (`null` when none was given), and so does a revision: the message of the save that replaced that version. `femtocms activity` has the columns `at, user, via, action, target, message`, and `entries revisions` has `replacedAt, replacedBy, message, authoredBy, status, title, id` (`replacedBy` and `authoredBy` swapped places).
- **CORS allows `Femtocms-Message`.**
- **An invite returns `invitation`, not `message`.** MCP `invite_user` returns `{ user, keyId, invitation }` and `femtocms keys create --invite --json` prints `{ key, info, invitation }`: `message` now means the reason of a write, and the note holds the new key.

### Added

- **A message on every write.** Optional, trimmed, one line without control characters, at most 500 characters; refused, never cut or ignored, when empty, too long or on several lines. The CLI takes `-m, --message <text>` on the write commands only (so Commander refuses it on a read), the HTTP API the header `Femtocms-Message` (percent-encoded UTF-8: `encodeURIComponent`, and a literal `%` is `%25`), and MCP the argument `message` on every write tool except `get_preview_url` and `get_media_url`. The message goes on every row the operation writes (a batch of items, the user and key rows of an invite), and a save that changes nothing stores nothing. It is refused on a read, on a write that records nothing (`render`, a preview or media link, an upload session's start, parts and abort, an import's files and its session's `complete`, `prune` without `apply`) with a hint to the request that does record, over `/mcp` as a header, and from a submitter key. It is checked before the write counts against a key's limits, so a refused message uses none, except on `prune` without `apply`, which is refused after the write is counted, as any write the limits let through.
- **`media.upload` is logged,** for every way to upload (a file, base64, a URL, an upload session's `complete`, MCP, a form's attachment). An upload that finds the same file already stored logs nothing.
- **An alt-text edit is logged** as `media.update` with `detail` `{"alt": true}` (never the text); with making the file public in the same call it is one row `{"alt": true, "public": true}`. An edit to the same text logs nothing.
- **`femtocms guide`** says every write takes `-m "<why>"`, and its news and form guides use it. The MCP instructions tell the AI to pass a message on every write and to read `list_activity` with `target=<id>` before changing what someone else worked on.
- **Migration `0013_v15.sql`:** `message` on `activity` and `entry_revisions`, the back-fill of media rows, and two indexes, `activity_collection(collection, at)` and the partial `activity_public_media` (a scoped reader's public-file rows).

### Decisions

- **The header, not the body.** A message belongs to the request, not to the write's body, which differs for each write, so one header covers every route, the CLI sends it in one place, and MCP (which has no headers) takes the same text as an argument. Percent-encoding keeps a header to ASCII, which proxies and runtimes do not all pass through otherwise; a raw non-ASCII value is refused rather than guessed at.
- **A revision's message is the reason of the save that replaced that version.** An entry holds no message of its own: the reason for the current content is in the log (`activity --target <id>`), and the revision pairs it with `replacedBy`, who replaced the version.
- **One line, 500 characters.** A longer account belongs in an entry. A line is read in a table, in a revision list and by an AI that must not mistake it for a document.
- **A message is a note, never an instruction.** The instructions say so to the AI, and the reference says it in the Security notes. A submitter key sends none: it is public, so its words would reach staff and their AIs.
- **Readers get no log.** A reader is a website's server that reads non-public collections; nothing in the log serves it. The log opens to staff only, by the rule that a row is visible to whoever can read its target, which for staff comes down to the collection in scope, or a public file.
- **The `''` sentinel.** A media row whose file was gone when 0.31.0 upgraded has no known collection, and may be about a private file of any of them. It holds `''` (never a collection name), is shown as `null` and is read by managers and admins only.
- **Measured before shipped.** On 50,000 log rows (local measurements) a 50-row page read 51 rows unscoped, 205 for a scoped contributor or editor and 51 for a manager's `collection=` filter, where the straight query read 48,506 to 94,755. A scoped read is one statement with one bounded branch per scope collection and one for public files; the partial index `activity_public_media` is there because a site with no public files read 2,654 rows without it.
- **Uploads and alt text are logged** because "who put this file here, and who changed what it says" is the same question as for an entry. The sweep that deletes unused form uploads still logs nothing.

### Action needed

- Run femtocms upgrade (database version 15), and upgrade the CLI and the Worker together: an older Worker does not read Femtocms-Message and loses the message.
- Contributors and editors can now read the activity log of the collections they may read (femtocms activity, GET /api/activity, MCP list_activity), with names and messages but without keyId or connection. Tell your team. Readers and submitters still get 403.
- Scripts that send Femtocms-Message must percent-encode it as UTF-8 (encodeURIComponent; a literal % is %25). A raw non-ASCII or broken % value, an empty or multi-line message, one over 500 characters, a message on a read or on a request that records nothing, and any message from a submitter key are refused.
- Media uploads (media.upload) and alt-text edits (media.update with detail.alt) are now in the activity log: scripts that count log rows by action will see them.
- The invitation note that invites return (with the new key) is now the field invitation instead of message, in MCP invite_user and the CLI's --json output, so it is never mistaken for a write's message. Update scripts that read it.

Run `femtocms upgrade`: the database version goes from 14 to 15.

## 0.30.0 (2026-12-20)

A tidy release: one runtime dependency out, and the seams where two parts of femtocms said different things made the same. Collection definitions are JSON only, `deploy` and `destroy` never ask a question, an `href` that names nothing is refused (and `check` compares a page's entry links with it), and the headline of an entry is read by one rule everywhere. There is no migration and the database version stays 14. `femtocms/render` does not change.

### Changed

- **Collection definitions are JSON only.** `collections create --file` and `collections update --file` read a definition with `JSON.parse`: a `.yaml` or `.yml` file is refused before it is read (`<path> is YAML. Collection definitions are JSON only: write the same keys as JSON (femtocms guide news prints an example)`), and any other file that is not JSON is refused with `<path> is not valid JSON (collection definitions are JSON only): <reason>`, so YAML text in a `.txt` file is refused too. Markdown front matter in `entries create --file` and `entries update --file` is read as before (that is what `yaml` stays for).
- **`deploy` and `destroy` never ask.** With several Cloudflare accounts and no `--account`, `CLOUDFLARE_ACCOUNT_ID` or saved site account to decide, `deploy` lists them and stops (it was a menu at a terminal). Without R2 it stops with the dashboard link (`R2 is not enabled on this Cloudflare account. Enable it at https://dash.cloudflare.com/<account>/r2/overview (it works within the free tier, but Cloudflare may ask you to add a payment method), then run the command again`) instead of waiting for Enter; D1 is reused by name when you run `deploy` again. `destroy` always needs `--confirm <worker-name>`; without it, or with a name that does not match, it throws (`--confirm "<given>" does not match the Worker name "<name>". Nothing was deleted`), exits non-zero, and `--json` prints `{ "destroyed": true }` only after a successful delete (a mismatch used to log a line and exit 0 with `{ "destroyed": false }`). `cf auth login` and the workers.dev registration, which hand the terminal to `cf`, stay. The destroy hints in CLI messages and the reference show `--confirm <worker-name>`.
- **An `href` placeholder must name something.** Every `{...}` in a collection's `href` must be an entry property (`id`, `slug`, `status`, `publishedAt`, `unpublishAt`, `createdAt`, `updatedAt`) or a top-level field name of the collection, and no `{` or `}` may stand outside such a pair. Otherwise `collections create`, `import` and `collections update` are `validation_failed` on `href`: `href names something the collection does not have: {author.slug}, {nosuch}. href takes the collection's top-level field names and the entry properties id, slug, status, publishedAt, unpublishAt, createdAt, updatedAt`, or `href has a "{" or "}" outside a placeholder such as {slug}`. An update that renames or removes a field the stored `href` uses, without changing `href`, is refused as well, saying how to fix it (`href uses {from}, and this update renames that field to "to": change href in the same update to use {to}`, and `href uses {field}, and this update removes that field: change or clear href in the same update`); before, it warned and left entry links with an empty part. A label-only update is not checked, and an import refuses an export whose definition breaks the rule.
- **One headline rule.** The headline of an entry is its `title` field when it has a value, else its slug, else its id, in feed item titles and in the names shown in the trash, revisions and the activity log (the activity log still shows the id for entries of a private collection). Feeds used the first text field as a fallback and the trash, revisions and activity used the first text field outright. The `title` warning of `collections create` and `collections update` now names all of these uses. Activity rows already written keep their labels.
- **A feed item's description is the `description` field** when it has a value (trimmed, as plain text), else the HTML of the first Markdown field as before. The description is what `og:description` and the meta description read already.
- **"Database version" in user-facing text.** `femtocms deploy`'s and `upgrade`'s messages, and the reference (the section is now [Database version](docs/reference.md#database-version)), say database version where they said schema version, so that "schema" means a collection's definition. The settings key, internal names and the history in this file are unchanged.
- **`GET /api/me` answers `caps`** (`{ user, plan, caps: { list, batch } }`), the most entries a list page holds and the most items a batch takes, instead of `limits`, with no alias; "limits" stays the name of a key's write limits. The CLI reads `caps.batch` and still falls back to the smallest batch size when a Worker answers without it, so a 0.30 CLI works against an older Worker.
- **"HTTP API"** is the name in the reference, where it said REST API.

### Removed

- **`@clack/prompts`.** The runtime dependencies are now `commander` and `yaml`.
- **The `.yaml`/`.yml` definition files** (see Changed).
- **The `href` warnings** ("... an empty part there") of a rename or a removal: they are refusals now.

### Added

- **`femtocms check` compares entry links with `href`** (warnings only). An entry link is a list embed's own `data-href`, or the `data-href` of an item-level element in its `<template>`, with exactly one placeholder, `{slug}` or `{id}`. When it is absolute, protocol-relative or root-relative and differs from the collection's `href` (compared without a `#fragment`, a root-relative link against the `href` without its origin), `check` warns that feeds, the sitemap and canonical URLs use `href` and the two should be the same. A linked list whose collection has no `href` warns that its feed items have no links, the sitemap leaves it out and its article pages get no path-style URLs. A relative link (`news.html?slug={slug}`) and links with other placeholders are not compared. Each message appears once per file, and only when the site is reachable.
- **The field names the site reads, in one table** ([Field names the site reads](docs/reference.md#fields)): `title`, `description`, the first `image` field with a value, and the first `markdown` field, with who reads each and what happens without it.
- **Reference notes on roles and links:** a visitor column in the role table, the reach of an admin over MCP (no tools to list, create or revoke keys, nor for export, import, reset or the webhook, so a new admin key lands in a terminal), that expiry and write limits belong to the key and not the user, that preview tokens and signed media links are credentials of their own that outlive the key that made them, and that a file private to a live collection that no entry holds counts as unused for `media prune`.

### Decisions

- **Why the placeholder rule refuses.** An `href` that names nothing silently gave every link an empty part (`{author.slug}` is not a placeholder at all and stayed as written), and nothing said so until someone clicked. Refusing at the write is the earliest place to say it, as with any other invalid definition.
- **`check` warns and adds nothing.** An embed's `data-href` is not replaced by the collection's `href`: the page's own address stays in the page, and `check` only says when the two disagree.
- **`yaml` stays for front matter,** which is a file format of its own (a Markdown file with a header), not a way to write a definition.
- **Questions go, `cf` stays.** `deploy` and `destroy` may be run by an AI, which cannot answer a menu; every question had a flag or a stop with the fix in its message already.

### Action needed

- Collection definitions are JSON only: a .yaml or .yml definition file is refused. Convert such files to JSON with the same keys (femtocms guide news prints an example). Markdown front matter in entries --file is still read.
- deploy and destroy no longer ask questions: pass --account <id> when your Cloudflare login reaches several accounts (a site deployed before keeps its account), enable R2 and run deploy again when it says R2 is not enabled, and run destroy --confirm <worker-name>. A --confirm that does not match now exits with an error.
- GET /api/me answers caps instead of limits ({ user, plan, caps: { list, batch } }). Update scripts that read limits, and have teammates update the CLI: an older CLI sends entries batch in batches of 25.
- A collection href whose placeholder names nothing ({author.slug}, a missing field) is now refused, and so is an update that renames or removes a field href uses without changing href. Fix such an href in the same update. An export or a local site holding such an href is refused by import and by deploy's first move: fix href first with collections update (add --local for the local site).
- Feed item titles and the names in the trash, revisions and activity log now use the title field, else the slug, else the id (no longer the first text field), and a feed item's description is the description field when it has one. Rename the headline field to title (collections update with renamedFrom) where it has another name.

No migration: the database version stays 14. Run `femtocms upgrade` to get the new Worker.

## 0.29.0 (2026-12-20)

Removing a field. Until now a removed field's values stayed in the entries, hidden under the old name: export left them out without a word, and they came back when a field of that name was added again. Now removing a field deletes its values, and each entry keeps its content before the removal as a revision, so the removal can be undone. Changing a field's type or rules keeps the values as before, but the update now says how many no longer fit. See [Removing a field](docs/reference.md#fields).

### Changed

- **Removing a field deletes its values** from every entry of the collection (the trash included), in the same database batch as the new definition; before, they stayed stored. `allowRemove` (CLI `--allow-remove`) is still needed when entries hold values, and its `conflict` hint now says the values are deleted. Each entry that held a value first gets a revision of its content (`replacedBy` you, `replacedAt` the removal's time); its `updatedAt` and `updatedBy` do not change. This writes 4 D1 rows per entry that held a value (the revision, its 2 index rows and the entry), plus 1 per index on the field: 10,000 entries take about 40,000 of Workers Free's 100,000 daily row writes. A field inside a list (`list.sub`) is taken out of each item, keeping the items and their order.
- **The update answer lists `removed`**, as it lists `renamed`: `[{ "field": "body", "entries": 12 }, { "field": "items.sku", "entries": 3 }]`, the removed fields that held a value. The `collection.update` activity row has the same list in `detail.removed`.
- **Saves store only the fields the collection defines.** An update, publish or restore stores exactly the validated data; before, it carried along stored values of fields the collection no longer had.
- **Restoring a revision leaves out fields the collection no longer has** and warns: `This revision holds values for fields the collection no longer has: body, items.sku. They were not restored. To bring them back, add the field again (collections update), then restore this revision again.`
- **A rename onto a name that a removed field used is no longer refused.** The `conflict` for values left under the new name is gone, and with it the use of `allowRemove` for a rename's target: such a name is ignored, as any name the update does not remove. Without `renamedFrom`, the old name is a removed field (its values are deleted) and the new name an added one.
- **`payload_too_large` covers removals too:** `The update did not finish in one database batch, so nothing was changed` (it was `The rename did not finish …`). When the update removes a field, the hint describes a step-by-step removal: clear the field a few entries at a time, then remove it (a field without values needs no `allowRemove`).
- **MCP and CLI texts:** `update_collection` and its `allowRemove`, `restore_revision`, and `collections update --allow-remove` say that a removed field's values are deleted and kept in revisions.

### Added

- **A rule or type change warns with a count.** When a field that was there before changes its `type`, `maxLength`, `pattern`, `min`, `max`, `integer`, `options` or `multiple` (or a list changes those on a sub-field it keeps), the update checks the stored values, the trash included, against the field's new definition and warns with how many no longer fit, for example `"sku": 12 entries (trash included) hold a value that does not fit its new definition (does not match the pattern; too long), for example e_x1 (slug "spring-sale"), e_x2, e_x3, e_x4, e_x5. Each such entry is refused on its next save until the value is fixed or cleared ("sku": null), and export leaves the value out (listed in dropped).` Nothing is refused. The check reads up to 1,000 entries on Workers Free and 20,000 on Paid, and stops earlier once the values it read add up to 500,000 characters (10,000,000 on Paid); when it stops, it says `at least 12 entries of the first 1,000 values checked`, and a changed field whose values read all fit says `"sku": the first 1,000 values checked (trash included) fit its new definition; the remaining values were not checked.` (a field none of whose values was read says that its stored values were not checked). Before, nothing was said until an entry's next save failed.
- **Turning `unique` on warns about duplicates** (also when a unique field's type changes): `"sku" is now unique, but 3 values are each held by more than one entry (7 entries, trash included), for example "A-1" (e_x1, e_x2). These entries are refused on their next save until only one holds each value, and export keeps each value only on the oldest entry (listed in dropped).`

### Fixed

- **Removing a field inside a list failed (`500`) when a list held an item that is not an object** (a string, say). Such items are now kept as they are.

### Decisions

- **A type change is not a removal:** the values stay, with no conversion, and are counted when they do not fit. To start a field afresh, remove it in one update and add it in the next. Removing and adding the same name in one update is a type or rule change.
- **A changed field is checked against its whole new definition,** so a loosened rule counts nothing. `required`, `accept`, `maxSize` and a reference's `collection` are not counted; a `balance` is still checked against the lines and refused as before. A label-only change reads nothing.
- **The check runs after the update is saved,** so a failed check cannot undo it: the answer warns `The update was saved, but its stored values could not be checked (<message>).`
- **The removal writes its revisions in the same batch,** because a revision is the version a save replaces: the values a removal deletes would otherwise be in none. Revisions are not pruned in that batch; the entry's next save prunes them.
- **Undo goes through revisions:** add the field again, then restore the revision the removal kept, per entry (it brings back the whole entry as it was then; to bring back only the field, read the revision and write the value). It works while the revision is kept, not after an export and import.

### Action needed

- Upgrading to schema 14 deletes the values of fields removed before 0.29.0, which 0.28.0 and earlier kept hidden under the old name. Once upgraded, they are gone from the entries, and each entry that held one keeps its previous content as a revision: to get such a value back, add the field again (`collections update`), then restore that revision (`entries revisions <collection> <id>`, then `entries restore-revision`). Scripts that named a rename's target in `allowRemove` can drop it.

Migration: schema 14 deletes, in every entry (the trash and trashed collections included), the values of top-level fields its collection does not define and of sub-fields its lists do not define, writing a revision of each entry it changes first. It writes about 4 D1 rows per entry it changes (the revision, its 2 index rows and the entry), and D1 counts the rows of a failed attempt too, although nothing changes. On Workers Free (100,000 row writes a day), a site where about 25,000 or more entries hold such values may need more than one day's writes: check `usage` first (its entry counts, trash included, are the most the upgrade can change). Run `femtocms upgrade`.

## 0.28.0 (2026-12-20)

Private files. Every file was public: anyone who had its address could open it, and the address never ended, so a CV, a client's quote or the minutes of a meeting could not go on the site. Now a file can be private: it opens only for the people concerned, with a key or with a link that ends. A form can send a file with a submission. See [Private files](docs/reference.md#private-files).

### Added

- **Private files.** A file can belong to one collection with `public: false`, chosen at upload: `private=<collection>` on `POST /api/media` (`"private": "<collection>"` in an upload session, `media upload --private <collection>`, also with `--url`, MCP `upload_media` with `private`). It opens only for keys that read that collection (staff and readers; with a scope, only when the collection is in it). Anyone else gets `404`, as for a missing file, and a submitter key never opens it. The media object gains `private`: `false` for a public file, else the collection's name. A collection that does not exist, is in the trash, is public or is outside the caller's scope is refused, and nothing is stored.
- **An entry holds only its collection's private files.** An `image` or `file` field takes public files and files private to the entry's collection. Any other id is `validation_failed`, `media not found (missing, in the trash, or private to another collection)`, for every caller, so learning an id grants nothing.
- **An editor limited to some collections has an editor's rights on files private to them**, whoever uploaded them: alt text, replace, versions, making public, the trash with `force` (MCP: `update_media`, `replace_media`, `restore_media_version`, and `delete_media` with `force`). Public media, shared by every collection, is unchanged: a contributor's rights.
- **Making a file public.** `PATCH /api/media/<id>` `{ "private": false }`, `femtocms media update <id> --public`, MCP `update_media` with `private: false`. For good: the file leaves its collection and keeps its id and URL, and a public file is never made private (any other `private` on `PATCH` is `validation_failed`, with a hint that names copy). Logged as the new activity action `media.update`, only when the file was private.
- **Copying inside R2.** `POST /api/media/<id>/copy` `{ "private": "<collection>" }` or `{ "private": false }` (`femtocms media copy <id> --private <collection> | --public`, MCP `copy_media`) makes a new item, private to a collection or public: a new id, the source's current version, the caller as its uploader, never deduped. The bytes stay inside Cloudflare. It needs a key that opens the source and may upload into the target; a public copy of a private file also needs the rights of making the file public (else `403 forbidden`), so a contributor copies a private file only into another collection. It counts as one write, and is logged as the new action `media.copy`. For one file in two collections, for hiding a file that was public (copy it private, put the copy into the entries, delete the old one), and for a hired applicant's CV (from `applications` to `staff`).
- **Collections and the trash.** A collection that owns private files, live or in the trash, cannot be made public (`409 conflict`, with the count). Trashing it closes its files and ends every link to them (they are part of its trash item: `media prune` leaves them, and `usage` counts them as trashed); restoring it opens them again (old links stay dead); emptying the trash deletes them for good with it.
- **Links that end.** The `url` of a private file in an answer is a 1-hour link (`urlExpiresAt`), and `stableUrl` is `null`. `femtocms media url <id> [--expires 12h|7d|seconds]`, MCP `get_media_url` and `POST /api/media/<id>/url` make one for up to 7 days. Each version in `GET /api/media/<id>/versions` of a private file carries its own `url` and `urlExpiresAt`. Trashing or deleting the file ends every link to it for good: restoring it from the trash does not bring them back, and to end every link to a file you can trash it and restore it. Previews open the private files of the entry they preview.
- **Files from forms.** `for=<collection>.<field>` decides where a field's file belongs: private to that collection when it is not public, public when it is (`private` with `for` must name the same collection). A submitter's key may upload a file as the raw body with `for` into a `file` or `image` field that has `maxSize`, of a collection that is not public, answered `201 { id }`; the draft it then creates holds the id. `femtocms guide form --attachments` shows the whole form.
- **`maxSize`** (bytes) on `file` and `image` fields, any role: checked on every write that puts media into the field and on uploads with `for`.
- **The sweep.** Form uploads that no entry uses are deleted for good after an hour, 20 per run, after each submitter upload and on `media prune --apply`. The prune answer gains `swept` (the CLI prints `Deleted for good <n> form upload(s) no entry used.`), and `usage` gains `media.orphans` (CLI row `form uploads`).
- **Tools:** `femtocms media list` has a `private` column (the collection, or `-`); `femtocms export` downloads private files with the profile's key.
- **Export and import carry the collection, the uploader and the form-upload mark.** Each media item in `data.json` has `private` (`false`, or the collection), `createdBy` (the uploader's user id, or `null`) and `formUpload` (`true` for a form upload that is still private), so after a move an unused form upload is still swept (its `createdAt` is kept). An export from before 0.28.0 imports as public files with no uploader and no form uploads.

### Changed

- **Media objects gain `private`**, and `stableUrl` is `null` for a private file.
- **`true` and `false` are reserved collection names** (with `collections`, `media` and the rest), because they are the values of a media item's `private`. `private=false` (a query, a session body, a JSON string) is always a public file and `true` is always refused with a hint, whatever the collections. A copy into a missing or public collection answers `400 bad_request`, as an upload does, and `"false"` as a string is read as `false` on `PATCH` and `copy` too.
- **Public uploads never dedupe against private items,** and a private upload is never deduped.
- **A replace refuses `private` and `for`** (query or body) with `400` instead of ignoring them. It keeps the item's collection.
- **`PATCH /api/media/<id>` refuses unknown properties** (`validation_failed` naming each; only `alt` and `private` are taken), where it used to ignore them.
- **`femtocms media update` takes `--alt` or `--public`**, at least one (`--alt` was required).

### Decisions

- **One rule:** a private file opens for keys that read its live collection, as one SQL condition with no entry scan, so the media URL, lists and item routes all use it.
- **One property, `private`,** in every input and output: `false` for a public file, the collection's name for a private one (`private=<collection>` in an upload's query, `"private": "<collection>"` in a session or a copy). `true` is refused everywhere; a `private` key in a `{ url }` or `{ base64 }` body is `400`, never ignored.
- **`for` decides where a field's file belongs,** so a CV uploaded for `applications.cv` never becomes public because `private` was left out, and staff and submitters follow one rule.
- **Making public needs an editor's rights on the file:** an editor, manager or admin without a scope, or an editor limited to some collections for files private to them. Copying a private file into public media needs the same rights, so it is no way around them.
- **No move:** a file keeps its collection; copy (inside R2) + delete covers it with no in-use rule, and a private file's URL is a link that ends anyway.
- **Copy streams R2 to R2 in parts,** so a large file never crosses a client.
- **Built first with readers derived from the entries that hold a file;** replaced before release because every open needed an entry scan.
- **A link pins its version:** it opens the version it was signed for while that version is kept; a later replace does not end it, and a version dropped past the 10 kept is `404` (no fallback to the latest).
- **The sweep** takes 20 per run, "older than 1 hour" as `media prune` does, and "uses" as any entry (live or trashed), kept revision or field default, as `media delete --permanent`. A failure never fails the upload, a dry run deletes nothing, and the sweep writes no activity rows.
- **The sweep walks the form uploads with a cursor** (settings row `sweep_cursor`), so used uploads never block it; an orphan may wait one lap.
- **Form uploads are never listed or trashed by prune:** they are the sweep's. Prune needs an editor, manager or admin without a scope, and `usage` has counts only.
- **Usage has no separate private bytes;** `media.orphans` is a new bucket apart from `unused` and `recent`.
- **Upload sessions carry the collection** in the new column `media_uploads.collection`.
- **No `GET /api/media/<id>` route** is added; the item routes that exist answer `not_found` for a file the caller may not open.
- **`for` names a top-level field** and works with a raw body and with upload sessions; with `{ url }` or `{ base64 }` it is `400`.
- **`expires`** is `<n>h`, `<n>d` or whole seconds, from 1 second to 7 days, else `validation_failed` on `expires`; a link for a public file is `400`.
- **`POST /api/media/<id>/url` counts against no write limit** of a key, as MCP `get_media_url` and the preview-URL route.
- **`femtocms media upload --resume` with `--private` is refused:** the collection is set when the upload starts.
- **`media.update`** is logged only when a file is made public; alt changes stay unlogged.
- **Making a file public bumps no `public_seq` and sends no webhook:** a site fed by the webhook shows it after the next entry save or rebuild.
- **`maxSize` tightening:** an unchanged file over the new limit makes the next write of that entry fail, as with `accept`.
- **Export holds the files of live collections only** (those of a trashed collection are in the trash, which export leaves out). Every media item carries `private`, and a private one has its plain versioned `url` (`404` without a key).
- **Import checks the collection, the uploader and the form-upload mark:** a media `private` must name a collection of the file with `public: false`, and an entry may hold only public files and files private to its collection; a media `createdBy` must be a user of the file or of the site (as a key's `userId`), and `formUpload: true` on a public file is `validation_failed` (a form upload made public is ordinary media for good, so export writes `false` for it). The imported first version still records whoever ran the import. `femtocms export` sends the profile key only for private items, and only to the site's own origin (it refuses a private `url` on another origin). Keep an export folder like a password.
- **The guide** is `femtocms guide form --attachments` (an `applications` collection with a `cv` field), so each variant stays within the guide's 40-line cap; plain `guide form` points at it.
- **The MCP instructions stay as they are;** tool descriptions carry the guidance.

### Docs

- **Ledgers: which way the signs go, and a stock example.** The balance is what is left; a line that adds to it is positive, one that takes from it negative (write `10` and `-7` in JSON). The example is a `stock-moves` ledger by product, with a `description` that tells the AI the signs.
- **Private files in the reference:** "Private files" in Media and files (who opens, copying, the collection's life cycle), attachments under Submitter, `maxSize` under Fields, media rights under Scope.

### Action needed

- `PATCH /api/media/<id>` now refuses properties other than `alt` and `private` (it ignored them). Remove any others from your scripts.

Migration: schema 13 adds `media.collection`, `media.form_upload`, `media.link_seq` and `media_uploads.collection` (and an index); existing media stay public. Run `femtocms upgrade`.

Do not roll the Worker back to a version before 0.28.0 once private files exist: an older Worker serves them as public files.

## 0.27.1 (2026-12-19)

Small fixes found by running femtocms.yjm.app and by giving a fresh AI the site's use-case requests (bookings, a contact form, stock, a board for AI agents) with only the README to go on. It found only the news path: the other guides sat in the last sentence of "Teammates".

### Changed

- **A submitter's create checks the required fields.** A submitter's draft is all it ever sends, so an empty form post was saved as an empty inquiry. It is now `422 validation_failed`, naming each missing field. Staff drafts may still leave required fields empty. `guide form` marks `email` and `message` required.
- **The activity log names entries of private collections by id.** It copied the first text field (a form sender's name, or a slug that can be one) and keeps a year. Public collections still show the title.
- **No "no field named title" warning for a private collection:** no page shows it. Making a collection public warns, if it has no title field.
- **Media refusals name a scoped editor as one** ("An editor limited to some collections can move only media it uploaded …", hint "ask an editor, manager or admin without a scope"), not as a contributor.

### Docs and guides

- **README leads with "What do you want to build?"**: news, a form, bookings, stock and points (ledgers), totals (stats), a board for AI agents, a screen of your own. "AI agents: start here" replaces "add news to a landing page".
- **`femtocms guide` with no topic** says what each topic is for and where stock and agent boards are.
- **`guide form`:** the server code sends only the form's own fields (a submitter may set any field, so a visitor could set a staff `handled` flag). Answered messages are published, not trashed: in a private collection that shows them nowhere, and the record stays. A `429` without `Retry-After` no longer says "Try again in null seconds".
- **AI agents that must not edit each other's work get a user each** (own-draft rights and `createdBy` follow the user, not the key), as the reference now says.

### Fixed

- A runner test could fail when a parallel test took the port it watched (the first v0.27.0 release run failed so). It now watches a port below the ephemeral range.

### Action needed

- A submitter's post is now refused (`422`) when it lacks a required field. If a form's collection has a required field the form does not send (one staff fill in later, such as `reply`), every submission is now refused: make that field optional, give it a `default`, or have the server send it. Test with the form's key; a staff key may still save an incomplete draft.
- If your form's server forwards the whole post (`Object.fromEntries(formData)`), send only the form's own fields: a visitor could otherwise set any field of the collection. To refuse empty messages on a form made from an earlier `guide form`, mark `email` and `message` `required` with `collections update`.

Log rows written before 0.27.1 for private collections keep their label until the 365-day retention removes them.

No migration: the schema stays version 12.

## 0.27.0 (2026-12-19)

Stats: count, sum, average, minimum and maximum of number fields in one read. An AI asked for "December's sales" or "the average price" read every entry and added the numbers up itself, so the cost grew with the collection and took many requests. Now the database answers in one statement. See [Stats](docs/reference.md#stats).

### Added

- **`GET /api/<collection>?stats=<field>[,<field>…]`** answers `{ entries, stats: { <field>: { count, sum, avg, min, max } } }` over the entries a list with the same `filter` and `status` would match, with the list's visibility. 1 to 10 number fields; only values stored as JSON numbers count, and `avg`, `min` and `max` are `null` when nothing counts. Only `filter[...]` and `status` come with it: every other list parameter is `400`, naming it. Cached like a list without a key.
- **`femtocms entries stats <collection> <field>[,<field>…]`** (`--filter`, `--status`) prints a table `field count sum avg min max` and `entries: <n>`; `--json` gives the HTTP answer.
- **MCP `get_stats`** (`collection`, `fields`, `filter?`, `status?`) for every staff role, read-only. Its filter takes the shape `list_entries` takes, and its description tells the AI to use it for totals and averages instead of paging through `list_entries`.

### Decisions

- **`TOTAL`, not `SUM`,** so a sum past the 64-bit integer range is answered as a floating-point number instead of failing the read.
- **`avg` is computed in the Worker** as `sum / count`, `null` when `count` is 0.
- **Stats pin a field index:** an `=` filter on a field with `unique`, or with `index` outside `draft`/`pending`, walks that field's index. Stats have no order to keep, so they pin even where a list would not.
- **`stats` with `balance` is refused**, whatever the value of `balance`.
- **`status` works as on the list:** staff choose it; for everyone else the read covers published, live entries.
- **The fields come back in the order asked.**
- **The MCP instructions stay as they are;** the `get_stats` description carries the guidance.

No migration: the schema stays version 12.

## 0.26.0 (2026-12-19)

Ledgers: a number whose sum must stay within a range, even when many hands change it at once. A local test on 0.25.1 had 20 buyers each take one item from a stock of 10 by reading the stock, subtracting one and writing it back. All 20 got `200`, and the stock ended at 9: nineteen sales were lost without an error. The answer is to keep no such number. A ledger is an ordinary collection whose entries are lines (`+30` seats opened, `-2` seats booked), and the balance is their sum. femtocms refuses any line that takes a balance out of its range, in the same transaction as the write. See [Ledgers](docs/reference.md#ledgers).

### Added

- **The `balance` option.** On a top-level `number` field with `integer: true`: `"balance": { "by": "event", "min": 0 }`. `by` (optional) names a `reference` or `select` field whose values are the groups; without it, the whole collection is one group. `min` and `max` are integers, and at least one is required. A line is any entry not in the trash, whatever its status, so a draft is a provisional booking, publishing confirms it, and trashing cancels it. Each balance gets its own covering index, which does not count toward the 5 field indexes.
- **Every write that changes a sum is checked.** Creating, updating (a new amount, or a new group: both groups are checked), a batch, trashing or restoring a single line, and restoring a revision. A batch is judged by its end state, and a refusal carries `error.items[].index`. A refusal is `409 conflict` naming the group and its balance before the write, with a hint saying what is left. A caller who cannot read the collection (a submitter on a private ledger) gets only `No room left for this line`. Trashing or restoring a whole collection, and emptying the trash, check nothing.
- **Changing a balance is checked against the lines already written.** Adding one, moving `min` or `max`, or changing `by` is refused with `409 conflict` when the lines break it, naming up to 5 groups. Lines with an amount but no group block it too, and so do lines whose amount is not an integer (written before `integer: true`). The save is guarded against lines written meanwhile.
- **Restoring a line the ledger cannot count is refused.** A trashed line with an amount but no group, or with an amount that is not an integer, is `validation_failed` on restore. The hint gives the way back: remove the balance, restore the line, fix it, then add the balance again.
- **Import keeps ledgers in range.** An import whose lines leave a group out of range is refused with `409 conflict` naming the first group, and nothing is imported. A line with an amount but no group is `validation_failed`, reported with the other issues first.
- **Reading the balance.** `GET /api/<collection>?balance=1` answers one item per group, drafts counted, with `filter[<by>]`, `filter[<by>][in]`, `limit` and `offset`; any other parameter is `400`. Anyone who can list the collection may read it. The CLI has `femtocms entries balance <collection> [value]` (`--limit`, `--offset`), and MCP has `get_balance` (`collection`, `group?`, `limit?`, `offset?`). The MCP instructions explain ledgers and tell the AI never to change an amount that a ledger refused.
- **`femtocms guide form --reservations`** prints the setup for bookings with limited seats: an `events` collection, a private `reservations` ledger with `seats` as the balance by `event`, and a submitter key and a reader key, both scoped and kept on the site's server. The server books seats as negative lines and answers a `409` as "full".

### Changed

- **`femtocms guide form` is server-first.** The page posts to the site's own server, which holds the submitter key in `FEMTOCMS_FORM_KEY` and the site's URL in `FEMTOCMS_URL`, and posts to femtocms. A submitter key in a page is the exception, for a page with no server. The contact form example in the reference follows the same way.
- **An entry write loses to a concurrent change of its collection's definition, in every collection.** Every write of an entry (create, update, publish, a batch, trash, restore from the trash, restore a revision) is checked against the fields it read at the start. If a collection update changes the fields or the kind before the write is saved, nothing is saved and the answer is `409 conflict` `The collection changed while this was being saved`: read the collection again and retry. On a ledger, this keeps a tightened or newly added balance from being missed. Entry writes never conflict with each other through this check.
- **Trashing an entry loses to a concurrent edit of it, in every collection.** Moving an entry to the trash used to check only that its status had not changed. It now also checks its data, so an edit saved meanwhile wins, and the trash answers the usual `409 conflict` (`The entry changed while it was being saved`): read it again and retry. On a ledger, this keeps a line that was moved to another group or changed meanwhile from escaping the check.

### Decisions

- **A balance needs `min` or `max`.** It is a range rule; a plain total without a bound is not a ledger.
- **`by` is a `reference` or `select` field only.** Group values are listed to anyone who can read the balance, drafts included, so a `text` group (an email, a name) would list personal values from form drafts.
- **The end state is checked, not each line in order.** One check runs after all the writes of a request or batch.
- **No stored total.** The balance has its own covering index, and every check and read sums the group's lines from it, so the cost grows with the lines per group.
- **Kept as before:** a revision cannot be restored onto a trashed line (`not_found`), and a write that a key's limits let through counts even when the balance refuses it.
- **Renaming the `by` field is not rewritten for you.** Send `renamedFrom` on the field and the new name in `balance.by` in the same update; a `balance.by` that names the renamed field is `validation_failed` and says what to set.
- **Lines with an amount but no group block a balance change** (`409 conflict`, naming up to 5 of them). In an import they are `validation_failed`.
- **A group with no lines counts 0.** With `min: 1`, trashing a group's last line is refused. The unfiltered read lists only groups that have a line with an amount.
- **`limit` and `offset` work with `balance=1`,** and with MCP `get_balance`. `balance=0` is a plain list.
- **The balance index does not count toward the 5 field indexes** of a collection.
- **Hints say what is left:** `Only <n> left for <group>.` or `Nothing is left for <group>.` below `min`, `There is no room above <max> for <group>.` above it, and `Lines still use it.` when the write removes or lowers a positive line.
- **A balance read without a key is cached like a list** (`public, max-age=60`); with a key it is `private, no-store`.
- **The CLI prints the group value as stored:** a reference shows its id.
- **The reservation guide is a variant, `guide form --reservations`,** so each guide stays short. Plain `guide form` is reframed server-first.
- **A caller who cannot read the ledger learns only that there is no room.** It gets `No room left for this line` without the balance being read again, never a hint that the balance changed. At worst a visitor is told "full" at the very moment a seat came free.
- **Trashing or restoring a line names the group only to a caller who can read the collection,** as a write does.
- **A balance change that loses to lines written during the save says so:** `The lines changed while the balance was being saved`. The save also checks again that no line lacks a group.
- **MCP `get_balance` takes `group`, the group's value** (an event's entry id, say), not `by`: everywhere else `by` names a field, and a misread would quietly answer 0.
- **MCP texts name the error code `conflict`, not 409,** and tell the AI to tell the person when a ledger refuses a line: never book a smaller amount on its own, and never retry a ledger `conflict` as it retries other errors.
- **Guide snippets read the site's URL from the server's environment** (`FEMTOCMS_URL`), so a server copied to production never calls the local site.

No migration: the schema stays version 12.

## 0.25.1 (2026-12-19)

### Fixed

- **A write refused by a key's limits counts in none of them.** When one window was full, the key's other windows were still raised, so refused requests kept using them up: with `5/minute` and `100/day`, 100 requests in one minute closed the key for the UTC day while only 5 were accepted, and an AI agent retrying on 429 without waiting could use up its day with no write done. A refused write now gives back what it added, and is refused with the same `429 rate_limited` as before. A write the limits let through still counts even if it then fails for another reason (`403`, `422`, `409`), so a public form key cannot be used to test values (a `unique` email, say) without using up its limits. No migration.

### Docs

- [Key expiry and write limits](docs/reference.md#key-expiry-and-write-limits) and `femtocms guide form`: limits count the key's total, shared by every visitor of a page, so they cap what a form takes in but cannot keep it open against someone who wants to use them up. Protecting a public form from bots (Cloudflare Turnstile, WAF rate limiting rules in front of the site) is the site builder's part, outside femtocms.

## 0.25.0 (2026-12-18)

Roles as a firm fence: a key can end on a date or be capped, a new `submitter` role fits a key into a public form, and a user can be limited to some collections. A site that uses none of it behaves as before: no scope means the whole site, no expiry means never, no limit means no limit. The database schema is now version 12; `upgrade` applies it in place and prints no action needed.

### Added

- **Key expiry.** `keys create <user> --expires <date|7d|12h>` (HTTP and MCP `invite_user`: `expiresAt`, a date, which ends that UTC day, or a date-time with a zone). An expired key is refused like a revoked one, with its own code, `401 key_expired`. An OAuth child gets its parent's expiry. The owner always keeps an active key with no expiry. `keys list` shows `expires`.
- **Key write limits.** `keys create <user> --limit 5/minute --limit 100/day` (up to three, one per window: `minute`, `hour`, `day`, `month`, `year`; HTTP and MCP `invite_user`: `limits`). Windows are fixed UTC calendar windows (a day starts at 09:00 in Japan), so a burst at a window's edge can reach twice a limit. Every write counts, over HTTP, the CLI and MCP; a batch counts its items. Over a limit the write is refused with `429 rate_limited` and `Retry-After`. A batch larger than a limit is refused at once, without `Retry-After` and without counting anything, with a hint naming the batch size that fits. `keys list` shows each limit with its count in the current window. See [Key expiry and write limits](docs/reference.md#key-expiry-and-write-limits).
- **The `submitter` role**, for a public form: its key may sit in a page. It reads what a visitor reads, creates drafts in the list collections of its scope (answering `{ id }` only), and nothing else, `/mcp` and OAuth included. Its key always has write limits (`5/minute` and `100/day` when none is given). `femtocms guide form` prints the steps for a contact form. See [Submitter](docs/reference.md#submitter-the-key-of-a-public-form).
- **User scopes.** A submitter, reader, contributor or editor can be limited to some collections: `users add <name> --role editor --collections news,events`, `users set-collections <name> <a,b>` or `--all`, `users set-role <name> <role> [--collections a,b | --all]`; HTTP `collections` on `POST` and `PATCH /api/users`; MCP `invite_user` and `update_user` take `collections`. Outside its scope a user reads as a visitor and is refused every write (`403 forbidden`). A manager or admin never has a scope. A scoped editor or contributor has a contributor's media rights. See [Scope](docs/reference.md#scope-limit-a-user-to-some-collections).
- **Export and import carry them.** `users[].collections`, `keys[].expiresAt` and `keys[].limits` are exported, never the counters; files from earlier versions import as `null`. Import refuses a submitter without `collections`, a manager or admin with `collections`, a submitter's active key without `limits`, an owner key with `limits`, and malformed scope names or limits.

### Decisions

Six calls made while building this, each the stricter choice, so a key never gains more than it was made for:

- **A role changes to or from `submitter` only while the user has no active key.** Revoke its keys first (`keys revoke`, or `users remove` then `users add`). A public key must never silently gain reads, and a key made without limits must never silently become a form key.
- **Restoring a removed user:** a scope given in the call replaces the stored one; with none given, the stored scope stays when the new role may have one and is cleared for a manager or admin. Restoring as a submitter with no scope is refused.
- **What uses up a write limit:** every write, whatever the channel. An upload counts once, when it starts; its parts and its completion do not. A batch of n items needs n left in every window, or the whole batch is refused.
- **A scoped editor's or contributor's media rights are exactly a contributor's:** upload with alt text; trash, restore or delete for good its own uploads that no entry uses. No `force`, no prune, no alt-text edit, replace or version restore, even on its own uploads.
- **The owner's keys cannot have limits.** Expiry on them is allowed while the owner keeps one active key with no expiry.
- **A key with write limits or an expiry cannot create keys, invite users or import.** Otherwise a limited manager or admin key could make an unlimited one, and limits would narrow nothing. OAuth children are not affected: they copy the expiry and share the parent's counters.

## 0.24.0 (2026-12-18)

Five gaps found by walking through real site uses (news, blogs, events, shops, landing pages): each now works, or is refused instead of failing quietly.

### Action needed

- `eq` and `in` on a multiple reference, image or file field matched nothing, and `ne` matched every entry; all three are now refused with `400`. Use `contains` (`data-filter="tags[contains]=<id>"`).
- `sort` by a multiple reference, image or file field (it never gave a meaningful order) is now refused with `400`: remove it from `sort`, `data-sort` and any field's `index.sort`.
- An `index` on a multiple reference, image or file field, or an `index.sort` that names one, no longer does anything: `upgrade` drops the database index, and the next import, deploy or update of the collection's fields drops it from the definition. Remove it from definition files you keep.
- Markdown inside a list field is refused in new definitions and when added to a list. Definitions made before keep theirs, but those values still show as raw text: change the field to `textarea`, or move the text to a collection of its own.
- If your own Worker renders pages with `femtocms/render`, upgrade it too, so a single collection's embed on an article page and a `data-href` that is one placeholder render as femtocms renders them.

### Added

- **Links straight from a field.** A `data-href` that is one placeholder (`data-href="{url}"`) links to the value itself, unencoded: an external article, a sign-up button, a social profile. Inside a larger template (`go.html?u={url}`) values stay URL-encoded as before, `{slug}` still falls back to the id, and a value that is not a relative (`//host/…` included) or http(s) URL still gives no `href`: the value is checked after the spaces around it (NBSP and BOM too) and any tab or line break inside are removed, and the server writes `&` as `&amp;`, so neither can hide a `javascript:`. The same in `embed.js`, pages femtocms renders, `femtocms.php` and `femtocms/render`. See [Templates](docs/reference.md#templates-your-own-markup).
- **Tag pages.** A `multiple` reference, image or file field filters with `contains`, as a multiple select does: `filter[tags][contains]=<id>` (MCP `{ "tags": { "contains": "<id>" } }`, `data-filter="tags[contains]={id}"` in a tag page's template) lists the entries that hold that id.
- **`now` in a date filter.** On a `datetime` field and the built-in dates (`publishedAt`, `unpublishAt`, `createdAt`, `updatedAt`), `now` stands for the time of the request: `data-filter="date[gte]=now"` lists upcoming events, `date[lt]=now` past ones. Public answers are cached up to 60 s, so a list may lag by that much. On a field that is not a date, `now` is plain text.

### Changed

- **= on a multiple field is refused.** On a `multiple` reference, image or file field, `eq` and `in` matched nothing and `ne` matched every entry; they are now `400`, with a hint naming `contains`, as for a multiple select. Sorting by such a field (which ordered by the stored JSON text) is `400` too, with a hint listing the fields a list can sort by. Such a field can no longer carry an `index`, nor be a key of `index.sort`; a definition stored by 0.23 that has one still imports, deploys and updates, and the dead index is dropped from it.
- **A field that is the whole `data-href` is no longer encoded.** `data-href="{category}"` or `"{title}"` used to URL-encode the value; it is now the link as written, so `/`, `?` and `#` in the value make a path, query or fragment. `{slug}` and `{id}` (letters, digits, `-`) are unchanged.
- **Pages femtocms renders write `&` as `&amp;` in attributes inside embeds** (`deploy --site`, `/api/render` and so `femtocms.php`, `femtocms/render`), as browsers' own markup does. It means the same; markup outside embeds is written as before.
- **Markdown inside a list is refused.** A `list` field's markdown children were never rendered to HTML (the raw Markdown showed), so a new definition, or a markdown child added to a list, is refused with `validation_failed` at the child's `type`, suggesting `textarea` or a collection of its own. A definition made before keeps its markdown children through updates, `import` and `deploy`.

### Fixed

- **Shop info in the header of an article page.** On a page with `?slug=` in its URL, every entry embed took that slug, so a single collection's embed (shop info, site settings) asked for an entry that does not exist: it stayed empty, and a server-rendered page whose first embed was that one answered 404. A key the page gave that finds nothing is now asked again without it; a single collection answers with its entry, a list collection is still not found (also when that second request fails). An embed with `data-slug` is unchanged.

## 0.23.3 (2026-12-18)

### Added

- **The media list names the uploader.** `media list`, `GET /api/media` and MCP `list_media` give each item `createdBy` (the uploader's name, `null` when unknown), so a contributor's AI can see which media it may move or delete for good, and anyone can check whom existing media was credited to after the upgrade to 0.23.2. Media inside entries (public output) never carries it.

### Fixed

- **Texts that told people to do what their role cannot.** Hints, tool descriptions, the invite message and the reference sent some callers to steps their role is refused: emptying the trash (slug, unique-value and collection-name conflicts, `media prune`), restoring a collection (an admin only since 0.23.2), changing a field default (an admin), moving someone else's media (a contributor). Each now names only what the caller can do, or who to ask. The invite message says an editor, manager or admin publishes (not "the owner"), and no longer says admins can change everything. The reference's handover steps no longer list deleting media as the production company's, and the security notes, the trash section and the role ladder name `media delete --permanent` as the one delete that skips the trash.

## 0.23.2 (2026-12-18)

### Changed

- **Media permissions follow how far an operation reaches.** A contributor works on what no page shows, an editor on what pages show through operations that can be undone, a manager on what cannot be undone and on people, an admin on the shape of the site (the reference now says this before the role table). Media moves to that rule: an editor (and above) moves any media to the trash and restores it (`force` for media in use), and runs `media prune` (MCP `prune_media`); a contributor moves to the trash and restores only media it uploaded that no entry uses, and anything else is `forbidden`, naming the ids. Emptying the trash stays with managers and admins, restoring a collection with admins. MCP `delete_media` is offered to every staff role (a contributor's takes no `force`); an AI client sees the new tools after it reconnects.

### Added

- **Delete your own upload for good.** `media delete <id...> --permanent` (HTTP `permanent: true` on `POST /api/media/delete`, MCP `delete_media` with `permanent: true`) deletes media for good, skipping the trash, with every kept version, its files in R2 and any unfinished upload session. Only the person who uploaded it may, any role, and only while no entry, entry in the trash, revision or field default mentions it; otherwise nothing is deleted. It moves the items to the trash, deletes the files, then the rows, so a failure part way leaves them in the trash and running it again finishes. It answers `{ deleted }`, cannot be combined with `force`, and is logged as `media.delete` without the file name. It is for a photo uploaded by mistake; plain deletes still go to the trash. See [Media and files](docs/reference.md#media-and-files).
- **Media records who uploaded it** (schema 11). `upgrade` fills it in from each item's first version where that is still kept; media an `import` brings in from now on has no recorded uploader, belongs to nobody and goes through the trash as before (media imported earlier counts as uploaded by whoever ran that import). Uploading the same bytes again keeps the original uploader.

## 0.23.1 (2026-12-18)

### Changed

- **A manager can delete, prune and restore media.** `media delete` (MCP `delete_media`), `media prune` (MCP `prune_media`) and restoring media from the trash were admin only, while a manager could already empty the trash; now a manager can do all three, so a client's own top person can take down a wrong upload without asking the site's builder. Restoring a collection from the trash stays admin only. Each of these is recorded in the activity log as before.

## 0.23.0 (2026-12-18)

### Added

- **Field indexes.** A top-level field can carry `"index": true` (lists that filter on it in the default order) or `"index": { "sort": "-recommended,-publishedAt" }` (lists that filter on it and sort by exactly that `sort=` value), so such a list reads the few matching entries instead of the whole collection (a list sorted first by a field's value reads every match, still far fewer than the whole collection); other orders run as before. It is allowed on the field types a list can filter with `=`, at most 5 fields per collection; anything else is refused with `validation_failed`, saying what is allowed. femtocms builds and drops the indexes as definitions change, and `deploy` and `upgrade` build any that are missing (`Indexing fields`; `femtocms dev` prints `Indexed fields`). Building writes one row per entry, in any collection, that holds the field, and each later write of such an entry one more row per index; `collections create` and `update` warn when building wrote 1,000 rows or more. A missing index never fails a list. See [Fields](docs/reference.md#fields).
- **An index D1 refuses to build never fails an operation.** The definition is saved and the collection change (or `upgrade`, `deploy`) succeeds with a warning naming the index; lists work without it, and the next sync tries again.
- **MCP and `femtocms guide news`** tell the AI to index the fields that list embeds filter on in a collection that will hold thousands of entries.

### Changed

- **A list that filters with `=` on a `unique` or indexed field uses that field's index when it serves the list.** Before, a filter on a `unique` field read every entry of the collection although the field has an index. Other lists run as before.
- **D1 reads ride out about a second of overload.** The Worker tries a read up to 4 times (waits of 100–200, 200–400 and 400–800 ms) before answering `503 unavailable`, instead of 3 times within about 0.3 s. Writes are still sent once.

### Fixed

- **A failed server render says why.** When the Worker cannot render a page (one it serves, or one for `femtocms.php`), the logged error reads `HTTP <status> for <collection>[/<key>]: <message>` (for example `HTTP 503 for products: …`) instead of the bare message.

## 0.22.0 (2026-12-17)

### Action needed

- `activity` is a reserved collection name. An existing collection named `activity` still reads and updates by entry, but `GET /api/activity` is now the activity log, so the collection's list (or a single collection's entry) can no longer be read over HTTP or by the embed: move its content to a collection with another name.

### Added

- **Activity log.** The site records who did what, when, and through which connection (the key's label, or the app's name for claude.ai and ChatGPT, else its prefix): entry creates, edits, publishes, unpublishes, trash and restores, revision restores and review requests; collection and media changes; emptying the trash, one row per item deleted for good, so what happened to an entry stays answerable after it is gone; users, keys and OAuth connections; the webhook, import and reset. A row names its target with its title or name at the time. It never holds content (revisions do), a key or a request body. A row is written together with the change it records, and a save that changes nothing logs nothing. See [Activity log](docs/reference.md#activity-log).
- **Reading it:** `femtocms activity` (`--since 7d`, `--user`, `--action entry.`, `--collection`, `--target <id>`), `GET /api/activity` and MCP `list_activity`, for managers and admins, newest first. A manager, and an admin over MCP, does not see the keys and connections of admins, the owner and readers, as in `keys list`. `upgrade` adds the log (schema 10); teammates update their CLI (`npx femtocms@latest`) to use `femtocms activity`.
- **Retention:** rows older than 365 days are removed as new ones are written. Nobody can edit or delete a row, and `export` leaves the log out.

## 0.21.0 (2026-12-17)

A trim release: it removes features that an AI can do another way, old compatibility code and repeated text. See Action needed before you upgrade.

### Action needed

- Entry writes (`POST /api/<collection>`, `PATCH`, `PUT` on a single collection, and publish) refuse properties they do not take with `422 validation_failed`: put field values inside `data`.
- MCP tools refuse arguments they do not take, naming them (before, they were dropped): `create_entry` on a single collection takes only `data` and `status`, a contributor's `create_entry` takes no `status`, and `empty_trash` takes no `confirm`.
- `DELETE /api/media/<id>` and `delete_media`'s `id` are removed: send `POST /api/media/delete {"ids":["<id>"]}` (MCP `delete_media` with `ids`).
- Multipart uploads are removed: send the file as the body to `POST /api/media?filename=<name>`.
- Every teammate who runs the CLI updates it (`npx femtocms@latest`), not only the admin who upgrades: `GET /api/media` no longer takes `md5` and `size` (`400`) and `POST /api/media/prune` no longer takes `ignoreTrashed` (`422`), so `media upload` and `media prune` of a CLI from 0.15 to 0.20 fail on this Worker (the error says to update). To check for an existing file over HTTP, upload it again: the same bytes return the existing item.
- `GET /api/usage` no longer returns `imageFieldIssues`, and `upgrade` no longer lists image fields that hold other files. Such an entry fails on its next save, naming the field: pick an image, or make it a `file` field.
- `withdraw_review`, `entries withdraw-review` and `DELETE /api/<collection>/<id>/review` are removed: a review request clears when the entry is published; to take one back, tell the editor.
- `media prune --ignore-trashed` (`ignoreTrashed`) is removed: empty the trash first, then prune.
- `collections create` takes only `--file` (JSON or YAML). `--preset`, `--name`, `--label`, `--kind` and `--field` are removed; `femtocms guide news` prints the news definition to save as news.json.
- `users remove` no longer asks: drop `--yes` from scripts.
- Upgrade the Worker together with the CLI and `femtocms/render`. Pages cached from 0.15 lose "Load more" until re-rendered.

### Removed

- **`usage.imageFieldIssues`** and the image-field report of `upgrade` and `deploy` (a 0.14 migration aid). `GET /api/usage` no longer returns `imageFieldIssues`, and `upgrade` no longer lists image fields that hold other files. Such an entry fails on its next save, naming the field: pick an image, or make it a `file` field.
- **The schema-8 row-write estimate** of `upgrade` and `deploy`. `upgrade` no longer estimates the one-time 0.16.0 index build. Upgrading a large Workers Free site from 0.15 or older: if D1 refuses the migration, run `upgrade` again after 00:00 UTC.
- **`DELETE /api/media/<id>`** (it now answers `404`, with a hint naming the replacement) and MCP `delete_media`'s `id`. Send `POST /api/media/delete {"ids":["<id>"]}` (MCP `delete_media` with `ids`).
- **Multipart form uploads** on `POST /api/media` and `/replace` (they now answer `400`). Send the file as the body to `POST /api/media?filename=<name>`.
- **`collections create --name/--label/--kind/--field` and `--preset news`.** `collections create` takes only `--file` (JSON or YAML); `femtocms guide news` prints the news definition to save as news.json.
- **The `users remove` prompt and `--yes`.** `users remove` removes the user without asking, like MCP `remove_user` (`users add <name>` brings them back). Drop `--yes` from scripts: it is now an unknown option.
- **`deploy`'s search for the local URL** in the files of the current folder. `deploy` no longer lists files that mention the local URL, and `deploy --json` no longer has `localUrlFiles` and `localUrlScanStoppedEarly`: run `femtocms check` on your pages (it warns about a page that still points at the local server).
- **Withdrawing a review request** (MCP `withdraw_review`, `entries withdraw-review`, `DELETE /api/<collection>/<id>/review`). A request clears when the entry is published; to take one back, tell the editor. `request_review`, `reviewRequested` and `status=pending` stay.
- **The CLI's MD5 check before an upload and `GET /api/media?md5=&size=`** (`md5` and `size` now answer `400`, as unknown parameters, with a hint to update a CLI older than 0.21.0). The server still returns the existing item for the same bytes, so an upload run again makes no copy.
- **`media prune --ignore-trashed`** (`ignoreTrashed`, now refused as an unknown property, with a hint to update a CLI older than 0.21.0). Empty the trash first, then prune.
- **Compatibility code for 0.15 and 0.16:** `embed.js` no longer reads `data-femtocms-total` from pages rendered by 0.15, the renderer no longer falls back to `total` when a list answer has no `hasMore`, a media value without a `mimeType` is no longer taken for an image (so a `json` field holding `{ "url": … }` no longer shows as an image: this is intended; add `"mimeType": "image/png"` to such a value to show it as an image), `destroy` no longer sends `confirm` (which 0.16 Workers required), `entries batch` no longer explains a missing batch route of a site from before 0.19.0, and `dev --reset` no longer asks `GET /` of a local server that has no `/api`. Upgrade the Worker together with the CLI and `femtocms/render`. Pages cached from 0.15 lose "Load more" until re-rendered.

### Fixed

- **Entry writes refuse properties they do not take.** `POST /api/<collection>`, `PATCH /api/<collection>/<id>`, `PUT /api/<single>` and the publish body ignored unknown top-level properties, so `{"title":"x"}` without `data` created an empty draft and a misspelled `"publishAt"` was dropped. They now answer `422 validation_failed` with one issue per unknown name (`unknown property`, the accepted names in `expected`), as a batch item does, and save nothing; when the body takes `data`, the hint says field values go inside it. The checks for the caller's role, the collection and the entry come first, so a missing collection is still `404`.
- **`keys create --invite` names the site on a site served with `deploy --site`.** It read the site name from `GET /`, which is the site's page there, so the message named the host instead (and a folder without `index.html` made the invite fail before the key was made). It now reads `GET /api`, which every Worker answers with the site name.

### Changed

- **The hint for a non-image in an image field** says to pick an image, and to make the field a `file` field (`update_collection`) only when it is meant to hold other files too.
- **MCP tools refuse arguments they do not take.** Each tool's input is a strict object, so a misspelled or removed argument (such as `prune_media`'s `ignoreTrashed`, a contributor's `status`, or `slug` on a single collection's `create_entry`) is refused by name before the tool runs, and every tool's schema says `additionalProperties: false`. Before, the argument was dropped and the call went on without it.
- **MCP instructions:** the notes on building the website (embed defaults, hosting, article lists, the sitemap, deploying) go to admin sessions only. Contributors, editors and managers get about 1.2 KB less on every connect.
- **`femtocms guide news`** is 40 lines instead of 59: it points at the reference for renames, removals and date and number formats, and leaves out media notes that are not part of adding news.
- **docs/reference.md** is about 127 KB instead of 151 KB. The plan caps are stated once, in [Workers plan](docs/reference.md#workers-plan); version history is left to this file; the CLI table is a sentence and a link per row; the rebuild webhook section keeps what to do and drops its internals. It no longer says a batch takes 100 items on Workers Free (it is 25), gives `femtocms.php` no line count, and says `window.FEMTOCMS_BASE` is needed only when `embed.js` is served from somewhere other than the femtocms site.

## 0.20.0 (2026-12-17)

### Added

- **Number formats: `data-number-format`.** `number` groups the digits by the locale (`9570` → `9,570`) and `currency:<code>` shows an amount in that currency (`currency:JPY` → `￥9,570` for `ja`, `currency:USD` → `$9,570.00` for `en-US`), with `Intl.NumberFormat`. It goes where `data-date-format` goes, with the same rule: the element with `data-field` in a template, the list or article element (built-in markup too), or `<html>`; the nearest wins and an empty value counts as not set; the locale is the dates' one. Put a currency on the price's own element: a format on the list, article or `<html>` applies to every number there (a year too), and a field cannot switch it off. Only values stored as numbers and filled as text by `data-field` change; where no format applies, numbers are shown as stored. Any other value is ignored with a console warning (once per value); a currency code is not checked against a list (`currency:YEN` prints `YEN 9,570.00`). With a locale set (`<html lang>` or `data-locale`), `embed.js`, `femtocms/render`, `deploy --site` and PHP hosting give the same text. See [Number formats](docs/reference.md#number-formats).

## 0.19.3 (2026-12-17)

### Fixed

- **`deploy` and `upgrade` wait for the Worker they just uploaded.** For up to a minute after an upload, a request can reach an edge that answers the platform's 404 page, error 1042, no connection, or the Worker that ran before, so a second `deploy` stopped with "Could not verify the saved key", and an `upgrade` run right after a deploy read the old version. Both now ask `GET /api` every 2 seconds, for up to a minute, until it answers the version just deployed (`Waiting for the new Worker to answer at <url>`), before the owner key check, the image field check and the first transfer. If it does not answer within the minute (by the clock), they say so in one line with the last answer they got, and go on.
- **Saving an entry reads far fewer rows to prune its revisions.** The pruning ranked every revision of each changed entry on every save. It now steps to the 21st newest revision through the index and looks only at what is older. The same revisions are kept (the newest 20 plus each author's newest). Measured locally, rows read per changed entry with 0, 5, 20, 21 and 25 revisions went from 2, 56, 193, 202 and 241 to 3, 9, 24, 50 and 102. No migration.

### Docs

- [Moving a site to another Cloudflare account](docs/reference.md#moving-a-site-to-another-cloudflare-account) with the existing commands: export, `dev` and `import` in a new folder, `deploy --account`, then `destroy` the old site; what carries over (ids, former slugs, users and their keys) and what does not (the trash, revisions, OAuth connector keys, the webhook, the URL), and where to point the new URL.

## 0.19.2 (2026-12-17)

### Fixed

- A list without a template whose `data-href` reads through a reference (`data-href="/authors/{author.slug}"`) now asks for `expand=author`, so its links lead to `/authors/<slug>` instead of `/authors/`, as a template's `data-href` already did.

## 0.19.1 (2026-12-17)

### Changed

- **List embeds ask only for the fields their markup reads.** `embed.js`, `femtocms/render`, `deploy --site` and PHP hosting send `fields=` with the names a list's template binds (`data-field`, hidden elements included, `data-if`, `data-class`, `data-each`, the `{placeholders}` of `data-href` and of a nested list's `data-filter`), or, without a template, its `data-fields` (default `publishedAt,title`) and the `{placeholders}` of its `data-href`. A title-and-date news list no longer reads and renders every entry's Markdown body. Article embeds still ask for every field, because the page title and the server's head tags read the entry. See [What an embed asks for](docs/reference.md#what-an-embed-asks-for).
- **`femtocms/render`'s `RenderRequest` type:** a list request now carries `fields: string[]`. TypeScript code that builds its own list requests for `restLoader` must add it; plain JavaScript without `fields` still works and gets every field.

## 0.19.0 (2026-12-17)

### Action needed

- Markdown fields no longer come as HTML unless asked. Where you show Markdown as HTML, add `html=1` to `GET /api/<collection>` and `GET /api/<collection>/<id>`: the HTML is then in `html.<field>`, and `data.<field>` is left out. Without `html=1`, a Markdown field is only its source in `data.<field>`. Write answers (`POST`, `PATCH`, `PUT`, publish, unpublish) no longer carry `html`: read the entry again with `html=1`.
- If your own Worker renders pages with `femtocms/render`, upgrade it together with the Worker. An older renderer shows Markdown fields as source text.
- On/off query parameters (`html`, `total`, `force`, `new`) take `1`, `true`, `0` or `false`, and any other value is a `400`. `force` and `new` used to read anything but `1` as off.
- `GET /api/<collection>`, `GET /api/<collection>/<id>` and `GET /api/media` refuse query parameters they do not know (`400`). Names that start with `_` are still ignored. Remove other stray parameters from your scripts.

### Added

- **The site knows its Workers plan.** `deploy` and `upgrade` ask Cloudflare which Workers plan the account is on and print it before deploying (`Workers plan: Paid (detected): lists up to 1,000, batches up to 1,000`). `--plan free|paid` sets it instead. When detection fails, the site keeps the plan the last `deploy` or `upgrade` stored on this machine (detected or given with `--plan`), and is Free when none is stored; the line says which and how to change it with `--plan`. Detection reads every page of the account's subscriptions, and `deploy` and `upgrade` detect again every time. `GET /api/me` answers `plan` and `limits: { list, batch }`; only the CLI can set the plan. Local `dev` uses the Paid caps (`dev --plan free` for the Free ones). See [Workers plan](docs/reference.md#workers-plan).
- **Lists of up to 1,000 entries on Workers Paid** (100 on Workers Free, as before). A larger `limit` is lowered to the site's maximum, and every page holds `limit` entries except the last. A list answer carries `nextOffset` while `hasMore` is true: follow it to read a whole collection, on either plan. The CLI's `entries list` prints `More: --offset <n>`, and MCP `list_entries` describes the site's own maximum.
- **`html=1`** on `GET /api/<collection>` and `GET /api/<collection>/<id-or-slug>` gives Markdown fields as HTML in `html.<field>` (and leaves `data.<field>` out).
- **Saving many entries in one request.** `POST /api/<collection>/batch` takes `{ items }`, up to 25 items on Workers Free and 1,000 on Workers Paid (at most 10 MB), and saves them all or nothing in three D1 round trips. Each item names its entry by `id` or `slug`; `"create": true` creates an entry with a slug no entry holds. A failing item makes the whole request `422 validation_failed` with each problem in `error.items`; an entry changed by another write meanwhile makes it `409 conflict`; either way nothing is saved. Items that change nothing are not written and come back `unchanged`, so sending the same batch again is safe. MCP `save_entries` (with `destructiveHint`) and the CLI's `entries batch <collection> --file <items.json>` use it; the CLI sends a file in batches of the site's size and stops at the first that fails. See [Saving many entries at once](docs/reference.md#saving-many-entries-at-once).
- **`upgrade` says what else to change.** It reads the version production ran before the upgrade and, after `Updated:`, prints the `### Action needed` notes of every release it crossed, with what to do about a `femtocms/render` project or PHP hosting. `deploy` prints them when it replaces an existing production. `upgrade --json` adds `plan`, `from`, `to` and `actionNeeded`. The notes ship as `cli/assets/upgrade-notes.json`. See [Upgrade](docs/reference.md#upgrade).

### Changed

- **Markdown fields come as their source by default,** and as HTML only with `html=1` (see Action needed). MCP tools and write answers (`POST`, `PATCH`, `PUT`, publish, unpublish, review, restore) return no HTML.
- The built-in list display of `embed.js` (a list with no template) shows a Markdown field named in `data-fields` as HTML instead of source text.
- On/off query parameters follow one rule (see Action needed), and `GET /api/<collection>`, `GET /api/<collection>/<id-or-slug>` and `GET /api/media` refuse query parameters they do not know, with a hint listing the ones they take.
- A list with `fields` reads only the named fields from D1.
- A default list renders no Markdown: `GET /api/<collection>?limit=100` over about 1 KB of Markdown each costs 4 ms and 7 ms of CPU (median, p90, measured on Workers) instead of 12 ms and 25 ms.

## 0.18.1 (2026-12-16)

### Changed

- **Bold and italics work next to Japanese, Chinese and Korean punctuation.** `**`, `*` and `~~` used to show as text when a mark sat between punctuation and a CJK letter, as in `会場は**「まあぶオートキャンプ場」**です`, `これは**「重要」**` or `**（注）**詳細は下記`; they now render as `<strong>`, `<em>` and `<del>`, following the [markdown-cjk-friendly](https://github.com/tats-u/markdown-cjk-friendly) specification. Entries need no change: text that showed `**` now shows bold. Text without CJK characters or variation selectors renders as before. Text with a variation selector (such as `♠︎`, a symbol followed by U+FE0E) can change in rare cases, in both directions, as the specification asks (`**♠︎**A` is now text). `__` and `_` still do not work right next to CJK letters (`__「重要」__です` is still text); use `**`. See [Markdown](docs/reference.md#markdown).

## 0.18.0 (2026-12-16)

### Action needed

- Bare URLs and e-mail addresses in Markdown are no longer links. Ask your AI to find them in your entries and write them as `<https://…>` or `[text](https://…)`.
- Task lists (`- [ ]`) are plain text and a single `~` no longer strikes through; check entries that used them.
- If you added `white-space: pre-line` or similar to show line breaks, remove it.
- If your own Worker renders pages with `femtocms/render`, upgrade it too, so page descriptions keep spaces at line breaks.
- Bodies with line wrapping inside paragraphs, list items or quotes (imported with `--file`, say, or written at a fixed width) now show a line break at every wrap. To keep them as flowing text, join the wrapped lines; an AI can rewrite those bodies.

0.18.0 does not search entries for these itself: an AI can (list the Markdown fields and look for them).

### Changed

- **Markdown is rendered by femtocms's own renderer.** It is pulldown-cmark compiled to WASM, with an HTML writer that is femtocms's own. Measured on real Workers with 200 entries of about 1 KB of Markdown each, CPU per request (median, p90): `GET /api/<collection>?limit=100` 12 ms and 25 ms instead of 44 ms and 84 ms; the feed 5 ms and 12 ms instead of 11 ms and 27 ms; the first list request after a deploy 27–48 ms instead of 72–128 ms. An article page costs the same as before (it renders one entry). For ordinary content the output is the same as 0.17's (the 16 bodies of femtocms.yjm.app are byte-identical). What changes, see also [Markdown](docs/reference.md#markdown):
  - A single newline in a paragraph, list item or quote is a line break (`<br>`).
  - Bare URLs and e-mail addresses are no longer links; `<https://…>` and `[text](url)` are.
  - `- [ ]` and `- [x]` lists used to show checkboxes; they are now plain list items with the brackets as text.
  - A single `~` no longer strikes through (`10~20人` keeps its tildes); `~~text~~` still does.
  - `&copy;`-style entities come out as characters.
  - Markdown in image alt text is reduced to its text (`![a **b**](/x.png)` has the alt `a b`; 0.17 wrote `a **b**`).
  - A link whose URL hides a scheme behind an entity (`javascript&colon;`) is dropped (its text kept) instead of written inert.
- Page descriptions (`describeEntry`, `femtocms/render`) read a line break as a space. Upgrade `femtocms/render` in your own project to get it. It needs no WebAssembly and no bundler change: it renders no Markdown, only reads the HTML the CMS returns.
- `marked` is no longer used.

## 0.17.1 (2026-12-16)

### Fixed

- **The first `deploy` waits for a Worker that is not up yet during the move too.** A Worker deployed a moment ago can answer from an edge that does not run it yet (the platform's own 404 page, or no connection) for a few seconds. Only the check that production is empty waited for that; the move itself failed with `HTTP 404` and said production "may now hold part of the local content". Now the move sends a media upload again every 2 s while it gets such an answer, and the import again only on the platform's 404 page (a lost connection there may hide an import that went through), for up to a minute in all. A 404 from femtocms itself is a real answer and is not sent again, in the emptiness check too (it used to retry every 404). When the move still fails, `deploy` looks at production again: still empty → nothing was moved, run `femtocms deploy` again; content there → the import most likely went through and only its answer was lost, so run `femtocms deploy` again to finish (it moves nothing and prints the summary), and `destroy` and `deploy` only if entries are missing (check with `femtocms entries list <collection>`); production cannot be read → the cautious message as before.
- **`export` from the local site leaves out the local owner key.** `femtocms --local export` (or `export` in a folder not deployed yet, or with the local site's URL and key in `FEMTOCMS_URL`/`FEMTOCMS_KEY` or a saved profile) used to write the local owner key's hash, so moving the content by hand (`export`, then `import` into production) made that key, which `femtocms dev` prints on every start and keeps in `.femtocms/local.json`, a working admin key in production. The export now leaves it out and prints `Left out the local owner key: it is printed by femtocms dev and must not work in production.` (`--json` adds `leftOutLocalOwnerKey: true`). Every other user and key is kept, and exports of production keep every key. `deploy`'s own move already left it out and uses the same code.
  - **If you already moved a local site by hand**, revoke that key in production: run `femtocms keys list`, find the owner's key that is not the one `deploy` printed for production (its prefix matches the start of the local key), and run `femtocms keys revoke <id>`.

## 0.17.0 (2026-12-16)

### Added

- **The `manager` role**, between admin and editor: everything an editor does, plus adding, changing and removing people and emptying the trash. A manager acts only on users whose role is `manager`, `editor` or `contributor`, and gives only those roles: an admin, the owner and readers (service accounts such as a website's server) are out of reach, and a removed admin or reader cannot be brought back by a manager. A manager may make other managers and act on themselves, so a client hands the role to a successor without the company that built the site. `users list` shows a manager everyone (the CLI prints `-` in the key column for users they cannot manage); `keys list` shows only the keys they may manage. The checks are in the server and hold under races (a manager's write that meets a user just made an admin changes nothing and answers `forbidden`), so the CLI, the HTTP API and MCP agree. `users add <name> --role manager`, `keys create <name> --invite` and the OAuth page accept managers. See "Users and roles" and "From build to handover" in docs/reference.md.
- **People on MCP**, for managers and admins: `list_users`, `invite_user` (creates the user, brings back a removed one, or gives an active user a new key, and returns the same handover text as `keys create --invite`, with `website` for its Website line), `update_user` and `remove_user`. All but `list_users` carry `destructiveHint`. Re-inviting never changes a role. Over MCP these tools act only on managers, editors and contributors and give only those roles, for admins too: no AI connected over MCP can invite, change or remove an admin, the owner or a reader, make an admin key, or rotate the owner's key (`forbidden`, with a hint to use the CLI or the HTTP API, where an admin still does all of that). `list_users` lists everyone. Listing keys, revoking a single key and the rebuild webhook stay with the CLI and the HTTP API.
- Managers empty the trash (`trash empty`, MCP `empty_trash`, `DELETE /api/trash`).

### Changed

- **Emptying the trash and resetting need no confirmation.** `trash empty`, MCP `empty_trash`, `DELETE /api/trash` and `POST /api/reset` no longer take the site name: the trash is the undo, and emptying it is the deliberate second step. Scripts that pass `--confirm` to `trash empty` must drop it (the CLI now refuses the unknown option); a `confirm` sent to the API or to MCP `empty_trash` is ignored. **Upgrade the Worker (`femtocms upgrade`) together with the CLI:** a new CLI's `trash empty` against a site still on a 0.16 Worker is refused, because that Worker still requires the confirmation. `destroy` keeps sending `confirm`, so it works against old and new Workers.
- Role lists in messages, hints, MCP instructions and the OAuth page name the manager where a manager qualifies ("ask an editor, manager or admin to publish it"); hints for people and emptying the trash say "Ask a manager or admin".
- The handover's editor line no longer mentions users and keys ("Editors write, publish and unpublish entries."); a manager gets its own line.
- Schema version `9` (migration `0007_v9.sql`) adds the manager role. SQLite cannot change the role check in place, so the users table is rebuilt once (one row per user); keys keep working. `dev`, `deploy` and `upgrade` apply it in place to a database at version 3 to 8. An export that holds a manager cannot be imported by femtocms 0.16 or older. **Use the 0.17 CLI with a 0.17 site:** femtocms 0.16 and older refuse a schema-9 database, so do not run an old CLI against an upgraded site, and a 0.16 CLI's `keys create <manager> --invite` prints a broken role line, because it does not know the manager role.

### Removed

- The `confirmation_required` error code.

## 0.16.0 (2026-12-16)

### Changed

- **Lists return `hasMore`, and `total` only on request.** Entry lists (`GET /api/<collection>`, MCP `list_entries`, `entries list`) and the media list now answer `{ items, limit, offset, hasMore }`. `total`, which counts every match and so reads every matching row, is added only with `?total=1` (MCP `total: true`); the CLI's `entries list` and `media list` ask for it, and both print their `Total:` line. A client that read `total` to see whether another page exists reads `hasMore` instead; "Reading a whole collection" in docs/reference.md loops until `!page.hasMore`. `embed.js` and the server render drive "Load more" from `hasMore` (the server writes `data-femtocms-more="1"` beside `data-femtocms-offset`). **Upgrade `femtocms/render` together with the Worker:** an older renderer loses "Load more" against 0.16, because it waits for `total`. `embed.js` still reads `data-femtocms-total` from pages rendered by 0.15, so cached pages keep their button.
  - A browser that cached 0.15's `embed.js` (served with `max-age=300`) may show lists without "Load more" for up to 5 minutes after the upgrade.
- **Public lists, the feed and the sitemap read about as many rows as they return**, not the whole collection. Measured on real D1 with a 3,000-entry site, rows read per request: a public list 8,353 → 116, the feed 8,316 → 82, an article page with three embeds 8,570 → 84. The order of every list is unchanged. The new indexes (below) serve the default order, `sort=-publishedAt` (what pages send) and `status=all`.
- **The webhook check reads tens of rows while nothing changes.** Each minute it reads a change signature from indexes: on the same site a quiet minute read 5,858 rows on 0.15 and reads 42 now. The exact comparison, a read of every public entry, runs only after something changed, for about three minutes (so a save that commits late is still seen). A scheduled `publishedAt` or `unpublishAt` arriving still sends the webhook with no write.
- **`usage` makes under half the statements and reads under a quarter of the rows** (62,307 rows in 37 statements → 14,020 in 15 on the same site; it checks image fields and counts in the one pass that reads every entry), and `media prune` reads less. Its scan pages are sized from the largest row seen so far and never exceed twice 0.15.0's.
- **Media serving and server render make fewer round trips.** A media file is served from one D1 statement (was two). A request reads each collection once, and `expand` reads its targets in one statement: a server-rendered article page with three embeds makes 8 round trips (was 11).
- Schema version `8` (migration `0006_v8.sql`): indexes for the list orders, the webhook check, the trash and the media list replace `entries_list`. `dev`, `deploy` and `upgrade` apply it in place to a version 7 database (and, as before, from version 3). **Applying it writes about 3 D1 rows per entry (one more for each entry with `unpublishAt` or in the trash) and 1 per media file (one more per trashed media file), once.** `upgrade` and `deploy` warn above 50,000 rows (half of Workers Free's 100,000 row writes a day); if D1 refuses it, run the command again after 00:00 UTC. Above 100,000 rows the one-time index build may not fit in one Workers Free day at all, and the warning says so: Workers Paid has no daily limit (rows beyond the included amount are billed). A saved entry writes about two more index rows afterwards.
- Text about Cloudflare limits names both plans where they differ: D1 size 500 MB on Workers Free and 10 GB on Workers Paid, Cron Triggers 5 and 1,000, CPU per request 10 ms and 30 s; the request body limit (100 MB on Free and Pro) belongs to the zone's plan, not the Workers plan. This covers `usage`, `get_usage`, `webhook`, the media upload hint and docs/reference.md.

### Added

- `?total=1` on entry and media lists (MCP `total: true`): also returns `total`.
- `databaseWarning` in `usage` (`GET /api/usage`, `get_usage`) when the database is 400 MB or more, 80 % of the Workers Free limit; the CLI prints a warning (Workers Paid allows 10 GB).
- **`limit_exceeded` errors (429).** Cloudflare's own limit errors, which are not momentary, now come back as `429 limit_exceeded` with Cloudflare's message and a `hint` that names both plans, instead of `500`: more D1 queries in one request than a Worker invocation may send, the daily D1 rows read limit, the daily D1 rows written limit, and the D1 size limit. They are never retried and never `unavailable`.

### Fixed

- The Cron Trigger limit on Workers Paid is 1,000 per account (the docs and the `webhook` hint said 250).
- The request body limit for uploads belongs to the zone's plan (100 MB on Free and Pro), not the Workers plan.
- The `usage` and `media prune` scans no longer re-read the rest of a collection for every page.

## 0.15.0 (2026-12-16)

### Added

- **Safe field renames.** `renamedFrom: "<old name>"` on a field in `collections update` (CLI, HTTP `PATCH /api/collections/<name>`, MCP `update_collection`) moves every stored value to the new name in all entries of the collection (the trash included) and in their revisions, in the same database batch as the new definition, with each value keeping its JSON type. The answer lists `renamed` (`from`, `to`, `entries`). `renamedFrom` is not stored, so running the same definition file twice is safe; it works on top-level fields only, and a rename that would collide with another name is `validation_failed` and moves nothing. Values that a removed field left under the new name are not replaced silently: the update is refused with `conflict` until `allowRemove` names the new name. A rename writes every entry and revision row of the collection (D1 Free allows 100,000 row writes a day); if D1 cannot finish the batch (`payload_too_large`) nothing changes. See "Fields" in docs/reference.md.
- **Removing a field that holds values needs `allowRemove`.** Without it the update is refused with `conflict`, naming each field and how many entries hold a value (the trash included), and the hint names both ways out. `allowRemove: ["<field>", "<list>.<sub>"]` (CLI `--allow-remove <field>`, repeatable; MCP `update_collection` `allowRemove`) confirms it. The values stay stored and return with a field of the same name.
- **Warnings.** A response may carry `warnings` (an array of strings) beside the collection or entry it returns; the CLI prints each as `Warning: …` on stderr. A collection with no top-level `title` field gets one on `collections create` and on each `collections update` that changes its fields, because the page title (`data-document-title`), `og:title` and the built-in markup's heading read `title`; `check` warns about `data-document-title` on an entry embed of such a collection. A write that leaves an entry published (create with publish, publish, update, `PUT` on a single collection, restoring a revision) warns about each reference the public cannot see (draft, scheduled, unpublished, or in a collection that is not public). An `href` that uses a renamed or removed field also warns.
- **Busy database is `503`.** Cloudflare D1's transient errors (`D1 DB is overloaded`, `Network connection lost`, `Requests queued for too long`, `Too many requests queued`) now answer `503 unavailable` with `retrySafe` and `Retry-After: 1`, not `500 internal`; `retrySafe: true` means nothing was written, so sending the request again is safe. The Worker sends a read again up to 2 times and never a write. The CLI retries a `GET`, and a request whose `503` says `retrySafe: true`, up to 3 times (never a streamed upload body), and otherwise prints the error and its hint. MCP returns the same fields.
- **Uploading the same file again returns the existing item.** `POST /api/media` answers `200` with that item and `existing: true` (its `alt` and file name kept) when a live item's current version has the same MD5 (computed by R2) and size, instead of `201` and a copy; `?new=1` (CLI `--new`, MCP `upload_media` `new`) makes a new item. `GET /api/media?md5=<hex>&size=<n>` lists the items with those bytes. `media upload` asks first, so a file the site has is not sent at all (`Already uploaded: <id> (same file)`). Not deduplicated: replace, upload sessions, `PUT /api/media/<id>`, trashed items and old versions. A failed import or upload that is run again no longer makes copies.
- **`media delete` takes several ids and checks use.** `media delete <id...> [--force]` (HTTP `POST /api/media/delete` `{ ids, force? }` giving `{ trashed }`, and `DELETE /api/media/<id>?force=1`; MCP `delete_media` with `ids`) moves 1 to 100 items to the trash, all or nothing (`media prune` is the way to clear unused files in bulk). It refuses media that live entries of live collections use, listing up to 5 uses per media, unless `force`. Revisions and trashed entries do not count. An id that is not a media id is `not_found`.
- Docs: the Markdown `/media/<id>` form with an example, a site Worker that caches rendered pages (`femtocms/render`) keeps them briefly (`public, max-age=60`, like the femtocms Worker) and never for long under a key that does not change when entries change, the "Caching" section's headers as measured on workers.dev (no HTML response arrives with an `ETag`), reading a whole public collection page by page (`fields=`, `limit=100`, `offset`) for a client-side search index, and the field types and `file` from the README. The guide covers renames, `--allow-remove`, warnings, re-uploading and `media delete`.

### Changed

- **Writes are faster and stop overloading D1.** Every `unique` field gets an expression index (created by `dev`, `deploy` and `upgrade` for existing sites, and kept in step by `collections create` and `update`; creating one on a large collection takes a moment once), so a write no longer scans the whole collection three times to check uniqueness. A PATCH, a publish or a create makes 3 sequential D1 round trips instead of 10: authentication, the collection and the entry are read in one batch, the checks run together, and the saved record comes from the write batch itself (nothing is read after it, so a saved entry can no longer answer `500`). A plain new file takes one D1 round trip instead of two.
- `media prune` leaves only media newer than 1 hour alone (was 24 hours); `usage`'s "recent" bucket follows.
- MCP `delete_media` with `id` answers `{ trashed: [id] }` (was `{ deleted: true, id }`), like `ids`. `DELETE /api/media/<id>` and `media delete` now refuse media that entries use unless forced (was: always moved).
- An unmatched path under `/api/` with an unknown key now answers `404` (was `401`).
- Schema version `7` (migration `0005_v7.sql`: `media_versions.md5`). `dev`, `deploy` and `upgrade` apply it to a version 6 database in place.

### Fixed

- A field rename no longer leaves its values behind unseen: with `renamedFrom` they move, and removing a field that holds values is refused until it is confirmed.
- A write that D1 refused for load no longer answers `500 internal`, and a saved entry no longer answers `500` because a read after the write failed.

## 0.14.0 (2026-12-15)

### Added

- **Files.** A new `file` field type takes any uploaded file (PDF, ZIP, audio, video), with an optional `accept` list (`application/pdf`, `image/*` or `.zip`, case-insensitive) checked whenever an entry is written. `image` fields take images only. The built-in markup shows a file as `<a class="fcms-file">` with its name and size (`.fcms-file-name`, `.fcms-file-size`; a `<span class="fcms-file">` inside a linked row), and a template can use `<a data-field>` (link; the file name when it has no text but whitespace and no element inside), `<audio>`, `<video>` and `<source data-field>` (removed when empty), and `data-field="x.size"` for a readable size. A file that is not an image is never an `og:image`, and `check` warns about an `<img data-field>` bound to a `file` field. See "Media and files" in docs/reference.md.
- **Replace a file, keep its id.** `media replace <id> <file|--url>` (HTTP `POST /api/media/<id>/replace`, MCP `replace_media`) stores a new version under the same id, so entries and pages follow it without being edited. The newest 10 versions are kept: `media versions <id>`, `media restore <id> --version <n>` (a restore is a new version, so it can be undone; MCP `list_media_versions`, `restore_media_version`). An image can be replaced only by an image; a changed type of another file comes back as a `warning`. Replace and restore need an editor or admin key. The `alt` text stays: an `alt` sent with a replace is ignored. No webhook is sent.
- **Two addresses per file.** `url` is now `/media/<id>/<filename>?v=<version>`, cached for a year because that version never changes; the new `stableUrl` (the same path without `?v=`) always serves the newest version for 60 seconds, for print, QR codes and Markdown. Both have an `ETag` and answer `If-None-Match` with 304. Media answers `Range` requests (206, 416, `If-Range`) and `HEAD`. A `?v=` that is gone serves the newest version. Markdown links to this site's `/media/<id>` are rewritten to the current versioned `url` in `html.<field>`, the article body and feeds.
- **Large uploads.** `POST /api/media?filename=<name>` takes the raw file as the body and streams it into R2 (`Content-Length` required, no cap of femtocms's own). Larger files go up through upload sessions (`POST /api/media/uploads`, 32 MiB parts, 24 hours to finish) that can be resumed. The CLI streams a file up to 64 MiB in one request and uses a session above that, with progress on a terminal and `--resume <uploadId>` after an interruption (`media upload`, `media replace`). `media upload --url` and `export`, `import` and `deploy` move large files without holding them in memory. `POST /api/reset` (and so `destroy`) aborts every unfinished upload session.
- `usage` (`GET /api/usage`, `get_usage`) counts every kept version and unfinished upload (an expired session is not counted, and reading usage cleans expired ones up), and sets `storageWarning` at 8,000,000,000 bytes (80 % of R2's 10 GB free storage); the CLI prints a warning. It also lists `imageFieldIssues`.
- The guide mentions `file` fields for PDFs and `<a data-field>`.

### Changed

- **`image` fields take images only.** An entry whose `image` field holds a PDF or other non-image can no longer be published, or have that field saved, until the field becomes a `file` field (`collections update`, field type `file`); no entry data changes, and reading is not affected. `upgrade` lists such fields (collection / entry / field) after it deploys; `GET /api/usage` reports them as `imageFieldIssues`. A `file` field accepts images too, so changing the type is always enough.
- The upload limit of 20 MB now applies only to the buffered inputs: a multipart form `file` and JSON `{ base64 }` (MCP `upload_media` and `replace_media` with `base64`). Raw uploads, the CLI, `--url` imports, `export`, `import` and `deploy` have no fixed cap of their own; Cloudflare's request limit (100 MB on the Free plan) bounds a single request, which the CLI stays under with sessions.
- A media object (and an image or file field read back) now carries `stableUrl` and `version`, and `url` ends in `?v=<version>`. `POST /api/media` without `?filename=` and with a Content-Type other than multipart or JSON is `400`.
- Schema version `6` (migration `0004_v6.sql`: media versions and upload sessions). `dev`, `deploy` and `upgrade` apply it to a version 5 database in place.
- `femtocms --version` is handled before the commands, and the root option is `-v` only, so `media restore --version <n>` can take `--version`.

### Fixed

- The CLI no longer says `Scheduled: … (publishes at …)` after publishing an entry now when this machine's clock is a little behind the server's (the server sets `publishedAt` to its own time). An entry counts as scheduled only when `publishedAt` is more than a minute ahead of this machine's clock.

## 0.13.0 (2026-12-14)

### Added

- **Date formats.** `data-date-format="yyyy.MM.dd"` on a template's `<time data-field>`, on a list or article element (the built-in markup too), or on `<html>` for the whole site shapes the date text; the nearest one wins. Tokens: `yyyy`, `MM`, `M`, `dd`, `d`, `HH`, `H`, `mm` and `E` (the weekday in the locale, `土` or `Sat`); every other character is kept. Values follow `data-time-zone`, and `datetime` stays the ISO value. embed.js and the server renderers (`deploy --site`, PHP hosting, `femtocms/render`) give the same text. Without the attribute, dates are unchanged. See "Date formats" in docs/reference.md.
- The guide mentions `data-date-format` next to the `data-time-zone` advice (tokens are case-sensitive: `yyyy` and `dd` are lowercase).

### Fixed

- Dates render faster: each renderer reuses its date formatters. A 100-item list with two dates each went from about 8 ms to under 2 ms of CPU on the server render, with the same text.
- An invalid locale (e.g. `<html lang="en_US">`) no longer drops a valid `data-time-zone`; the date is formatted in that zone with the runtime's locale. An unknown zone warns once per render instead of once per date.

## 0.12.3 (2026-12-14)

### Fixed

- **Security (PHP hosting):** the `.htaccess` that `femtocms php --out` writes now denies any `.femtocms` path (any depth, any case). Running `femtocms dev` in the site folder creates `.femtocms/local.json` with the owner key, and uploading the whole folder by FTP could make it downloadable. The command also warns when the folder has a `.femtocms/`, and the docs and the guide say never to upload it. A folder whose `.htaccess` was written by an earlier version keeps it: run `femtocms php --out` again and merge the new line from `.htaccess.femtocms` (`RewriteRule (^|/)\.femtocms(/|$) - [F,NC]`), or add it after `RewriteBase`.
- `dev` prints its process id (`PID:` in the ready summary, `pid` with `--json`), and the guide, README and reference say to stop it by that PID or with Ctrl-C, not by name: `pkill -f "femtocms dev"` can stop another project's dev.
- `preview` (CLI) and `get_preview_url` (MCP) name the entry's own page from the collection's `href` with `?preview=`, e.g. `https://example.com/news/<slug>?preview=…`, instead of always `news.html?slug=<slug>&preview=…`. The HTTP response of `POST /api/<collection>/<id>/preview` has it as `pageUrl` (`null` without an `href`).
- README, reference and the guide say that publishing on the local site is fine and the approval rule applies to the live site.
- The guide says to move news already written in the page into femtocms with its original date (`--published-at`), then replace the static markup; to set the site's time zone on `<html>` (`data-time-zone`, since a server render uses UTC); and that commands run as `npx femtocms …` when femtocms is not installed.

## 0.12.2 (2026-12-14)

### Fixed

- Article pages of a site served by `deploy --site` (and pages rendered for PHP hosting) no longer name the address they were asked at as their canonical URL. On a routed collection (an `href` with `{slug}` or `{id}` in its path), `<link rel="canonical">` and `og:url` now use the host of the collection's `href`, so the workers.dev address and the custom domain no longer each claim the page. The host is read from `href` when the page renders, so changing it needs no deploy. A query-style `href` (`news.html?slug={slug}`) gives no route, so those pages keep the canonical on the host that was asked. A former slug's `301` still stays on the host that was asked, so `dev --site` on 127.0.0.1 and the workers.dev address are never sent to production.
- The page that holds a routed collection's article embed (for example `_article/news.html`), opened at its own path with no key (`/_article/news`), now answers 404 in its empty state instead of an empty page with status 200. This applies only when no other embed on the page renders, and never to the home page (`/`). `?slug=` on that page, path-style URLs, previews and pages that are no route's target are unchanged. PHP hosting (`/api/render`) does not apply it: femtocms.php does not tell the Worker which page file it sends, so such a page there still answers 200.
- `deploy` and `upgrade` warn (and go on) when a routed collection's `href` points at this machine (`127.0.0.1`, `localhost`, `::1`), since canonical URLs name that host.
- The embed code printed after `deploy` and `dev` follows the site folder: the list links to the collection's route path (`data-href="/news/{slug}"`) and loads the site's own `/embed.js`, instead of `news.html?slug={slug}` and the Worker's full URL. Without a site folder it is unchanged.
- `media prune` (MCP `prune_media`) no longer trashes media that only an entry's kept revision uses, so `restore_revision` no longer fails with `validation_failed` after a prune. Such media now counts as in use, in `usage` (`get_usage`) too. Revisions of a trashed entry count like the entry (pruned only with `--ignore-trashed`).
- The MCP instructions of admins and the owner now include the step to check for entries waiting for review (`list_entries` with status `"pending"`); before, only editors got it.
- The MCP `update_entry` description now tells the AI to read the collection's and fields' descriptions (tone, length, what to avoid) and follow them when rewriting an entry, as `create_entry` does.
- docs/reference.md describes how to attach a custom domain from a terminal (`wrangler triggers deploy` with a temporary config), keeping the workers.dev address that femtocms's commands use.

## 0.12.1 (2026-12-14)

### Fixed

- `deploy --site` and `dev --site` no longer fail with "Invalid routes in `run_worker_first` … makes it redundant" when a page with embeds sits under a collection's article URLs (for example a list page at `news/index.html` beside the href `https://example.com/news/{slug}`). Pages that a route already sends to the Worker are left out of the list, and they are still rendered.

## 0.12.0 (2026-12-14)

### Added

- **Former slugs.** When an entry's slug changes, the old one keeps leading to the entry. `GET /api/<collection>/<old slug>` (and MCP `get_entry`) returns the entry with its current slug, and pages femtocms renders (`deploy --site`, PHP hosting, `femtocms/render`) answer the old article URL with a `301` to the current one. embed.js on a `?slug=` page replaces the old slug in the address bar. A former slug reserves nothing: an entry that takes it as its own slug wins. Drafts, scheduled, expired and trashed entries stay hidden by their former slugs too, and writes by a former slug are `not_found`. See "Former slugs" in docs/reference.md.
- `export` writes each entry's former slugs as `formerSlugs` (newest first) and `import` restores them. Older exports import as before.
- `femtocms/render`: `RenderResult.redirect` is the URL to send a former-slug request to; `renderResponse` answers it with a `301`. A `route` page's canonical URL now names the current slug.
- femtocms.php passes the Worker's `301` on to the visitor and does not cache it. Regenerate it with `femtocms php --out <dir>`.

### Changed

- Schema version 5 (a new table, `entry_former_slugs`). `femtocms upgrade` (or the next `deploy`/`dev`) applies it in place to schema 3 and 4 databases; the content stays.

## 0.11.1 (2026-12-13)

### Fixed

- `femtocms check` no longer calls `<script src="/embed.js">` an error. That is the right tag on a site served by `deploy --site` (or `dev --site`). Pass `--url <site URL>` to check such pages against the Worker that serves them. Without `--url`, the API checks are skipped with a warning. Other relative paths (`embed.js`, `../embed.js`) are still an error.
- `femtocms check` no longer warns "filter placeholders need an entry embed around the list" when the article element has no end tag. The lists inside the article template now count as inside the article.

## 0.11.0 (2026-12-13)

### Added

- Lists inside an article: a list embed in an entry embed's `<template>` may use the entry's values in `data-filter`, e.g. `publishedAt[lt]={publishedAt}` with `data-sort="-publishedAt" data-limit="1"` for the previous article, or `category={category}&slug[ne]={slug}` for related ones. A missing value leaves the list empty (never unfiltered). The Worker's site serving, `femtocms php`, `femtocms/render` and embed.js all render them, and "load more" keeps the values. `femtocms check` checks the names against the article's collection and warns about placeholders outside an article; `femtocms guide news` links the previous and next articles this way. See "Lists inside an article" in docs/reference.md.
- `GET /feed/sitemap.xml`: every public entry of a public list collection with an `href`, with `lastmod`; at most 50,000 URLs. Name it in your website's robots.txt. See "Sitemap" in docs/reference.md.

### Changed

- `femtocms/render`: the exported `RenderRequest` type changed. A list request's `filter` is now `[parameter, value]` pairs (e.g. `["filter[category]", "menu"]`) instead of text, and the request has `empty`. `renderHtml` and `renderResponse` take no loader, so pages rendered through them need no change. What breaks is code that calls the loader from `restLoader(...)` with a request it builds itself: `filter: "category=menu"` now throws; pass `[["filter[category]", "menu"]]` and `empty: false`. A loader is never called with `empty: true` (the renderer shows the empty state instead of asking).
- embed.js is about 1.1 KB larger.

## 0.10.1 (2026-12-13)

Fixes: deploying right after a site is created or destroyed, user names, and owner keys in imports. A custom domain added in the dashboard is kept by `deploy`, `upgrade` and `webhook` and removed by `destroy` (now stated in docs/reference.md).

### Fixed

- The first `deploy` waits for the new Worker before checking that production is empty: right after the Worker is created its workers.dev URL can answer 404 (or not at all) for a few seconds, which stopped the content move with "checking whether it is empty failed (HTTP 404)". It now tries again every 2 seconds for up to a minute.
- `deploy` right after `destroy` with the same name: Cloudflare refuses the bucket name for about a minute (code 10073, "same-name recreation is blocked until ..."). `deploy` now waits until that time (at most 2 minutes) and creates the bucket then. Any other failure to create the bucket says a site destroyed a moment ago may be the cause, and to wait a minute and run `deploy` again.
- A user name cannot start with `-`, which commands would read as an option. Adding, renaming and importing such a user is refused.
- Only the owner can import the owner's keys. Another admin could import a key for `u_owner` whose secret they held and then act as the owner; such a key is now an issue (`keys[i].userId`) and the import is refused.

## 0.10.0 (2026-12-13)

PHP hosting: pages on an Apache host (Xserver and the like, also in a subfolder beside WordPress) arrive rendered, through a small `femtocms.php` that the Worker renders for. Without `femtocms php`, nothing changes.

### Added

- PHP hosting: `femtocms php --out <dir>` writes `femtocms.php` (about 180 lines, PHP 7.4+, no Composer), `femtocms-config.php` with a new key of the reader user `site-render`, `.htaccess` rules (path-style article URLs included) and `femtocms-cache/.htaccess` into a site folder; `--base /lp/` serves it in a subfolder beside an existing site (WordPress at the root, say) with every rule in the folder's own `.htaccess`. Upload it to an Apache host and pages arrive rendered: `femtocms.php` has the Worker render each page, keeps it 60 seconds and serves it like a static file; when the Worker cannot be reached, the last copy or the plain page (rendered by `embed.js`) goes out. Your `femtocms-config.php` and `.htaccess` are never overwritten (an existing `.htaccess` gets `.htaccess.femtocms` beside it), and `deploy --site` leaves these files out. See "PHP hosting" in docs/reference.md.
- `POST /api/render` (any valid key): renders a posted page with the data the public sees, as a served site's page is rendered.

### Changed

- `render` is a reserved collection name. An existing collection named `render` still reads and updates, but `POST /api/render` is now the render endpoint, so new entries cannot be created in it: move its content to a collection with another name.

## 0.9.0 (2026-12-13)

Server rendering of embeds: the Worker can serve your site and render its embeds, and `femtocms/render` does the same in your own project. Without `--site`, nothing changes.

### Added

- `deploy --site <dir>`, `upgrade --site <dir>` and `dev --site <dir>`: the Worker serves a folder as the site, and pages with embeds are rendered before they are sent (content visible to search engines, AI crawlers and link previews). The folder is remembered in `.femtocms/`; `--site none` takes the site down. A deploy or upgrade without a folder is refused while production serves a site. See "Serving your site" in docs/reference.md.
- Path-style article pages: a collection whose `href` path holds `{slug}` or `{id}` gets a route (`/news/<slug>`) to the page holding its article embed, built at deploy. Missing entries are 404 pages in their empty state.
- Head tags on article pages: canonical, `og:title`, `og:type`, `og:url`, `og:image`, `og:description` and `<meta name="description">`, only where the page has none.
- `GET /api`: the site description plus `siteServing`. `GET /` is unchanged while no site is attached.
- `femtocms/render`: `renderResponse` and `renderHtml` for an Astro middleware or your own Worker, reading a femtocms site's public API.
- `data-time-zone` on an embed element or `<html>`: the time zone for dates (a server render uses UTC without it).

### Changed

- `embed.js` is built from one renderer module shared with the server, and leaves elements marked `data-femtocms-rendered` as they are (it only wires their "Load more"). It is about 1.4 KB larger.

## 0.8.0 (2026-12-13)

Feeds, a rebuild webhook for static sites, entries that expire, and unique values. The database schema is now version 4, and a 0.6.x or 0.7.x site is upgraded in place: `dev`, `deploy` and `upgrade` apply the new migration and keep the content.

### Added

- RSS feeds: `GET /feed/<collection>` for every public `list` collection, the 20 newest entries the public can see. See "Feeds" in docs/reference.md.
- `href` on collections: where an entry's page lives on your site (`https://example.com/news/{slug}`), used for the feed's item links.
- Rebuild webhook: `femtocms webhook <url>` (and `GET/PUT/DELETE /api/webhook`, admin only, not in MCP). Within about a minute of a change to what the public sees, production POSTs to the URL once, for example a Cloudflare Pages, Netlify or Vercel deploy hook. `femtocms webhook` shows the last successful delivery (`lastSentAt`) and the last attempt (`lastAttemptAt`) with its status and error. Setting it with the CLI also registers the minute Cron Trigger it needs (`PUT /api/webhook` alone does not), so only a site with a webhook uses a Cron Trigger slot (Workers Free allows 5 per account). The local site refuses the command, because `dev` runs no cron. cf cannot remove a Cron Trigger, so `webhook --clear` swaps it for a yearly one that does nothing; delete it in the Cloudflare dashboard to free the slot. See "Rebuild webhook" in docs/reference.md.
- `unpublishAt` on entries: a published entry stops being shown to the public at that time and stays published for staff. Set it with `entries publish --until`, `--unpublish-at` on create and update, MCP `publish_entry` / `update_entry` / `create_entry`, or the HTTP bodies; filter and sort on it like `publishedAt`. Exported and imported (optional, so a 0.7.0 export still imports) and kept in revisions.
- `unique` on `text` and `number` fields: no two entries of the collection may hold the same value (entries in the trash count). A duplicate is `validation_failed` with a hint naming the entry that holds the value. Turning `unique` on does not check existing entries; `export` leaves a repeated value out of the newer entry and lists it under `dropped`, so the export still imports.

### Changed

- `webhook` is a reserved collection name.

## 0.7.0 (2026-12-12)

Hard input rules for text fields, and exports that say what they leave out. No database change: a 0.6.0 site keeps working as is.

### Added

- `pattern` on `text`, `textarea` and `markdown` fields: a regular expression the whole value must match, checked on every write. Soft rules still go in the field's `description`. See "Fields" in docs/reference.md.
- Export lists the stored values it leaves out because they no longer pass their field's definition (for example after adding a `pattern`), under `dropped` in data.json. `export` and `deploy` print them as a warning; before, they were left out silently.

## 0.6.0 (2026-12-12)

A cleanup release: less code, one way to do each thing, and `femtocms dev` no longer needs wrangler.

### Upgrading from 0.5.0

The database schema is now version 3, and a 0.5.0 database (version 2) reads as "mismatch". `dev`, `deploy` and `upgrade` stop before they change anything and print a short message:

> The local database was made by an older femtocms (its schema is not version 3), so this version cannot use it. Nothing was changed.
> To keep its content: export it with the femtocms version that made it, rebuild (femtocms dev --reset deletes the local database), then import the export with this version. See "Schema version" in docs/reference.md.

For production the message names the profile and says `femtocms --profile <name> destroy, then femtocms deploy --name <name>` for the rebuild.

1. Export with 0.5.0: `npx femtocms@0.5.0 --profile <name> export --out <folder>` for production. For the local site, run `npx femtocms@0.5.0 dev` in another terminal (this version's `dev` refuses the old database), then `femtocms --local export --out <folder>`; export only uses HTTP, so either version's export works. Keep the folder out of git (it holds drafts, user names and key hashes), for example under `.femtocms/`.
2. Rebuild. Production: `femtocms --profile <name> destroy`, then `femtocms deploy --name <name>`. Local: `femtocms dev --reset`.
3. Import: `femtocms --local import <folder>` with the new `dev` running, before `deploy`, or into an empty production.

If production is outdated too, follow only the production steps; they rebuild the local site as well. A site made by femtocms 0.3.x first moves its content into 0.5.0 (import its 0.3.x export with 0.5.0), then follows these steps with a 0.5.0 export, because this version refuses a 0.3.x export. Details: [Schema version](docs/reference.md#schema-version).

If an older femtocms (0.4.x) says a site must be rebuilt after you used 0.6.0 on it, update femtocms instead; do not follow its steps.

### Removed

- `after` and `before` on entry lists. The HTTP API ignores them (before, `after=<id>&before=x` answered 400; now the request succeeds and both are ignored), the MCP tool `list_entries` no longer has them, and the CLI rejects `--after` and `--before` as unknown options.
- Import no longer downloads media by URL. Files come from the export's `media/` folder or must already be uploaded, and `url` in `data.json` is ignored. A media record without an uploaded file fails the import with an issue at `media[i]` that names the media id and file name: `The file of media "<id>" (<filename>) is not uploaded. Upload the file first, then import again`. The `media[i].url` issues and the error "Could not fetch the media. Nothing was written to D1" are gone.
- 0.3.x exports are refused: `users` and `keys` are required (`users must be an array`, `keys must be an array`). Entries without `createdBy` or `updatedBy` import with both null.
- `femtocms check` no longer warns about 0.3 and 0.4 names (removed `data-*` attributes and removed templates). A `<template data-pager>`, `data-empty`, `data-error` or `data-prevnext` is now the item template, in `check` and in `embed.js`.
- The repair hints for a saved profile that has no D1 database ID or no Cloudflare account ID.
- The `FEMTOCMS_WRANGLER` environment variable and the wrangler npx hint. The cf tool and `FEMTOCMS_CF` stay.

### Changed

- `usage` is now a reserved collection name (it joins `collections`, `media`, `trash`, `keys`, `users`, `me`, `export`, `import` and `reset`).
- The schema-mismatch message is short: it says what happened and the three steps (export with the old version, rebuild, import), and points to the reference. It no longer prints a numbered rebuild procedure.
- `femtocms dev` runs the Worker on miniflare `5.20261208.1` directly, with no wrangler and no cf. The first run downloads it with `npx` into the npx cache (about 217 MB installed, never into your project). `FEMTOCMS_MINIFLARE=<path to an installed miniflare package>` runs the local site offline or from a copy installed elsewhere.
  - `.femtocms/wrangler.json` is no longer written, and a stale one from an earlier version is deleted. No `.wrangler/` folder appears.
  - The local server's log lines (`Ready on ...`, `Applied migration <file>`, request logs, Worker `console` output) go to stderr, so `dev --json` prints only its JSON on stdout.
  - Progress lines: `Starting the local server (Ctrl-C to stop)` is now printed first; the summary follows once the server is ready. The line `Applying local database migrations` is gone. (An answering port is the signal that the schema check and migrations are done: the saved port is bound only after them.)
  - The error after a non-zero exit is now `The local server exited with code <n>` (was `wrangler dev exited with code <n>`). A runner that cannot start says `The local server stopped before it was ready (exit code <n>). End of its output: ...`, followed by an npx hint when npm refused the version (a `min-release-age` setting).
  - On a busy port, a new or current local database is migrated before the `Address already in use` error appears. A first run on a busy port therefore leaves an unreferenced migrated database under `.femtocms/state/v3`; `dev --reset` removes it.
  - Ctrl-C during the first npx fetch ends `dev` quietly (exit 0, nothing saved).
- `deploy` reads the local database with the same local runner (a read-only check before anything is created on Cloudflare) and starts it in the background to move the content. cf is used only for production. The old 60 second wait and its message `The local server did not answer at <url> within 60 seconds` are gone, and a newer local database now names its real schema version.
- Cache headers: `GET /api/<list>?preview=...` and `GET /api/<single>?preview=...` from a caller without a key now get the public cache headers (`public, max-age=60` and an `ETag`). They ignore the token and serve public content, so no draft is involved. Requests with a key, and entry reads with `?preview=`, stay `private, no-store`.
- MCP `list_entries` rejects a malformed filter key whose field or operator name is empty or contains `]` (for example `title][ne`) with `Invalid filter format`. Before, such a key was re-parsed into a different operator. This is a fix.
- Media: the media type comes from the extension of the stored file name, decided by the server, and the CLI no longer has its own table. With `media upload <path> --filename <name>`, keep the extension in `<name>`: `--filename hero` for a PNG stores `application/octet-stream`.

### Wording

- `femtocms preview --ttl <bad>` no longer fails before any request with `--ttl must be an integer number of seconds from 1 to 2592000 (got: "...")`. It sends the value and shows the server's error: `ttlSeconds must be an integer from 1 to 2592000 (seconds)`.
- An unknown `--field` type no longer fails with `--field "..." has an unknown type "...". Available types: ...`. The server's validation error is shown, for example for `--field a:nope`:
  ```
  Error: Invalid collection definition
    fields[0].type: Invalid option: expected one of "text"|"textarea"|"markdown"|"number"|"boolean"|"datetime"|"select"|"image"|"reference"|"list"|"json" (expected: text | textarea | markdown | number | boolean | datetime | select | image | reference | list | json)
  ```
  A malformed spec (not `name:type[:required]`) still fails in the CLI before any request.
- `entries get <single>` makes one request instead of two.
- The MCP server instructions are unchanged (the text is byte-identical).

### Embed default markup

The built-in list and entry markup of `embed.js` is now a default template that goes through the same rendering as your own templates. Three differences, otherwise the same output:

- Default elements carry `data-field="<name>"`, and the list link carries `data-href` with the raw `data-href` value (for example `<a class="fcms-link" data-href="/news/{slug}" href="/news/a">`).
- Default images carry `width` and `height` when the media has them, and the attribute order is now `class`, `data-field`, `src`, `alt`, `width`, `height`, `loading`.
- `data-fields` may name `id`, `slug` and `status`; they show as `<span class="fcms-field fcms-field-id" data-field="id">` (before, nothing was shown).

Styles written for `.fcms-*` classes keep working. The embed gets smaller (4756 to 4629 bytes minified and gzipped).
