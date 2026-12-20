# femtocms 0.33.0 design: invitations are tickets, your own keys (rotate, child keys), one rule set for CLI, HTTP and MCP

Against main 9ba144a (0.32.1 released, database version 16). Source: the owner-reviewed draft (design0330), verified against
the code, with the owner's decisions applied. The draft's MCP tools/list CPU item shipped in 0.32.1 and is not part of this.
Owner decisions (binding):

1. **An invitation holds a one-time ticket, not a key.** `fcmsi_` + 32 base62 characters, stored as a pending row of `keys`
   (`ticket_hash` kept after use, `ticket_until` while unused), database version 17 (`0015_v17.sql`). It is exchanged exactly
   once by a guarded UPDATE that swaps the row's hash in place (the key id never changes). It is valid 7 days, fixed, or until
   the key's own expiry when that is sooner. A ticket sent as a key is `401` "This is an invitation, not a key" with no D1
   call. Exchange: `POST /api/keys/redeem`, `femtocms login --key fcmsi_…` (saves the profile, prints only the prefix), and
   the OAuth sign-in page (shows the new key once, then Continue). A second exchange is `409` plus a `key.reuse` activity
   row at most once an hour per key; nothing is revoked automatically. The owner cannot be invited. Invitation notes made
   before 0.33.0 hold real keys and keep working; the upgrade note says to revoke those keys and invite again.
2. **Rotation.** `femtocms keys rotate` / `POST /api/keys/rotate` swaps the calling key's hash in place. Children are kept
   unless `--revoke-children` (HTTP and MCP: `revokeChildren: true`), which revokes all of the key's children in the same
   operation (the docs say to use it when a key may have leaked: a thief could have made children). The old secret stops at
   once. Logged as `key.rotate` with the caller's message. The CLI saves the new key into the profile, and refuses on an
   environment or local connection instead of printing it.
3. **Own child keys.** `femtocms keys create --child --label <app>` / `POST /api/keys`. They share the parent's write limits
   and counters (no limits of their own), end no later than the parent, may have a narrower where rule of their own (both
   rules are checked), and are revoked with the parent or one by one.
4. **Only root keys manage own keys** (list and revoke own keys, rotate, make children). Submitters can do none of it;
   readers can rotate, list and revoke but not make children. Own child keys and rotation are exempt from the 0.25.0 rule
   "a key with limits or an expiry cannot create keys", because they cannot widen anything.
5. **The OAuth page refuses child keys** (a hole: pasting an app's key made a sibling, possibly wider than the key pasted).
6. **One rule set.** The CLI, the HTTP API and MCP share the same core functions, rules and error answers. MCP gets
   `rotate_key` (with `revokeChildren`), `create_child_key`, `list_keys` and `revoke_key`, all on the caller's own keys
   only. A session connected through OAuth holds a child key, so these refuse there exactly as over HTTP. No exchange tool.
   The MCP cap on managing other people's keys does not change.
7. **Where keys live.** A `KEYS_NOTE` in every role's MCP instructions, a rewritten `PEOPLE_NOTE`, a "Where keys live"
   section in the reference, and the same line in the invitation note.
8. Version 0.33.0, CHANGELOG `## 0.33.0 (2026-12-20)`, action-needed notes in `cli/assets/upgrade-notes.json`.

Philosophy: very small, remove before add; never silently ignore a mistaken input; refinement over compatibility (pre-1.0).
Words: "data" not "db", "HTTP API" not REST, "database version". "Child key" means any key with a parent: an **app key**
(OAuth, `client_id` set; the reference called it a connection key) or an **own child key** (`client_id` NULL).

Out of scope: an exchange tool over MCP, configurable ticket lifetimes, own write limits for child keys, exporting child keys
or pending invitations, MCP tools for other people's keys, changing a key's label, expiry or limits after creation.

---

## 1. Data: migration `0015_v17.sql`, database version 17

```sql
-- Schema 17 (femtocms 0.33.0): invitation tickets. ticket_hash is the SHA-256 of the one-time ticket (kept after use, so
-- a second use is recognised); ticket_until is when the unused ticket ends, NULL once used (and for every other key).
ALTER TABLE keys ADD COLUMN ticket_hash TEXT;
ALTER TABLE keys ADD COLUMN ticket_until TEXT;
CREATE UNIQUE INDEX keys_ticket ON keys(ticket_hash) WHERE ticket_hash IS NOT NULL;
UPDATE settings SET value = '17' WHERE key = 'schema_version';
```

- `SCHEMA_VERSION = 17` in `worker/src/core/schema.ts` (and its comment). Every list of migration files (grep `0014_v16` in
  `worker/`, `cli/`, tests) gains `0015_v17.sql`.
- A **pending** row has `ticket_until IS NOT NULL`. Its `hash` is the ticket's hash too (it fills `hash NOT NULL UNIQUE`) and
  its `prefix` is the ticket's first 16 characters (`fcmsi_` + 10). Exchanging sets `hash` and `prefix` to the new key's and
  `ticket_until` to NULL; `ticket_hash` stays.
- `ticket_hash` and `ticket_until` are never exported, never imported, never in an answer.

## 2. Invitation tickets

### 2.1 Format (`worker/src/core/key-format.ts`, pure)

```ts
export const TICKET_RE = /^fcmsi_[0-9a-zA-Z]{32}$/;
export const INVITATION_DAYS = 7;
export function generateTicket(): string;   // "fcmsi_" + 32 base62, the same unbiased generator as generateKey
```

`generateKey` and `generateTicket` share one secret generator. `KEY_RE` does not change (a ticket never matches it).

### 2.2 Making one

`createKey(ctx, userRef, opts)` takes `invitation?: boolean`. `POST /api/users/:user/keys` accepts `invitation`
(`assertKnownKeys` list gains it); anything but `true`/`false` is `422 validation_failed`, issue path `invitation`, message
`invitation must be true or false`, expected `boolean`. With `invitation: true`, after the user is found (and before anything
is written), in this order:

| Case | Answer |
|---|---|
| the user is the owner | `400 bad_request` `The owner cannot be invited`, hint `The owner's keys come from femtocms deploy, or from keys create without --invite.` |
| the user is a reader | `400 bad_request` `<name> is a reader, and readers cannot use MCP, so there is no handover message`, hint `Use this key on a server and read through the HTTP API.` |
| the user is a submitter | `400 bad_request` `<name> is a submitter, and submitters cannot use MCP, so there is no handover message`, hint `Use this key on a server and write through the HTTP API.` |

The reader and submitter texts are today's `inviteUser` texts; move them into one helper that `inviteUser` and `createKey`
both call (the CLI keeps its own copy, as today).

The row is inserted by the same guarded INSERT as a key (same conditions), with `hash` = `ticket_hash` = the ticket's hash,
`prefix` = the ticket's first 16 characters, and `ticket_until` = the earlier of `createdAt + 7 days` and `expiresAt`. Label,
expiry, limits (a submitter cannot be invited, so no defaults apply) and where (`whereForNewKey`) are as for a key; `replace`
revokes the user's other keys now, as for a key. The `key.create` row's detail gains `"invitation": true` (only for an
invitation). The answer has **no `key`**: `201 { "invitation": "fcmsi_…", "info": KeyInfo }`.

### 2.3 A ticket never authenticates

- `bearerHash`: a token matching `TICKET_RE` throws, without a D1 call, `401 unauthorized`
  `This is an invitation, not a key`, hint
  `Exchange it for your own key first: npx femtocms login --url <site URL> --key <invitation>, paste it on an MCP connector's sign-in page, or POST /api/keys/redeem with {"invitation": "..."}.`
  (literal text; `bearerHash` does not know the site). Applies on `/api`, `/mcp` and `/media`.
- `keyStatement`, `issueChildKey`'s parent, the child-key parent (§3.5) and rotation (§3.3) add `AND k.ticket_until IS NULL`
  (a second guard: a pending row's hash is a ticket's, which `KEY_RE` already refuses).
- Export: `SELECT * FROM keys WHERE parent_key_id IS NULL AND ticket_until IS NULL`. The export mapping names its fields, so the
  ticket columns stay out (check it).
- The owner cannot be invited, so the owner's open-key guards need no change. `users remove` revokes pending rows with the
  rest; a pending row counts as an active key everywhere else (role change to or from submitter, import's checks).

### 2.4 `KeyInfo.invitation`

`KeyInfo` gains `invitation: { until: string | null; used: boolean } | null`: `null` for a key not made by an invitation
(`ticket_hash IS NULL`), `{ until: <ticket_until>, used: false }` while pending, `{ until: null, used: true }` once exchanged.
`SELECT` reads `k.ticket_hash IS NOT NULL` and `k.ticket_until` (never the hash itself). A pending key's `prefix` is the
ticket's.

### 2.5 Exchange: `redeemInvitation`

```ts
/** Exchanges a ticket for a new key of the same row. ctx is a public context with `from`. */
export async function redeemInvitation(
  ctx: Ctx, ticket: string, waitUntil?: (p: Promise<unknown>) => void, opts?: { mcp?: boolean },
): Promise<{ key: string; info: KeyInfo }>;
```

Steps, in order:

1. Read the row: `SELECT k.id, k.ticket_until, k.revoked_at, k.where_rule, k.refused_at, u.role, u.removed_at FROM keys k JOIN users u ON u.id = k.user_id WHERE k.ticket_hash = ?`.
2. No row, revoked, or user removed → `401 unauthorized` `Invalid invitation`, hint
   `Check that you copied the whole fcmsi_… text. A revoked invitation cannot be used: ask whoever invited you for a new one.`
3. `ticket_until IS NULL` (used) → the reuse record (one awaited batch: the `key.reuse` row of §2.6, then retention), then
   `409 conflict` `This invitation has already been used`, hint
   `If you exchanged it yourself, use that key (femtocms login saved it in your profile). If not, someone else did: tell whoever invited you now, so they revoke key <id> and invite you again.`
   No key is revoked: a person who ran `login` and then also pastes the ticket on a sign-in page would otherwise kill their own key.
4. `ticket_until <= now` → `401 key_expired` `This invitation has expired`, hint `Ask whoever invited you for a new one.`
5. Place: `assertKeyPlace(db, { keyId, where, refusedAt }, ctx.from, waitUntil)` → `403 key_where` (recorded as for a key).
   Checked before the ticket is used, so a thief outside the fence cannot burn it.
6. With `opts.mcp` (the sign-in page only; the role may have changed since the invitation was made): a reader →
   `403 forbidden` `A read key cannot use MCP; use a contributor, editor, manager or admin key.`; a submitter → `403 forbidden`
   `A submitter key cannot use MCP; use a contributor, editor, manager or admin key.` (the page's texts, §4; no hint).
7. One batch: the UPDATE, then the `key.redeem` row (§2.6, guarded by `changes() = 1`), then retention:
   ```sql
   UPDATE keys SET hash = ?, prefix = ?, ticket_until = NULL
   WHERE ticket_hash = ? AND ticket_until > ? AND revoked_at IS NULL
     AND user_id IN (SELECT id FROM users WHERE removed_at IS NULL)
   ```
8. No change (a concurrent exchange, revoke or removal won) → read the row again and answer by steps 2-4 (the loser of a
   race gets `409` and the reuse record).
9. Answer `{ key, info }` (`info` read after the write).

**HTTP:** `POST /api/keys/redeem`, body `{ "invitation": "fcmsi_…" }`.

| Case | Answer |
|---|---|
| an `Authorization` header | `400 bad_request` `Send the invitation without an Authorization header`, hint `POST /api/keys/redeem takes only {"invitation": "fcmsi_..."} and answers a new key.` (a ticket as the bearer is the §2.3 `401` first, from the middleware) |
| `Femtocms-Message` | `400` via `noRecord`, hint `An exchanged invitation records no message; leave it out.` (an entry in `NO_RECORD_WRITES`) |
| other properties | `422 validation_failed` (`assertKnownKeys(body, ["invitation"])`) |
| `invitation` missing or not matching `TICKET_RE` | `422 validation_failed`, path `invitation`, message `invitation must be the fcmsi_… text of an invitation note`, expected `fcmsi_ and 32 letters and digits` |
| exchanged | `201 { key, info }` with `Cache-Control: no-store` |

It has no key, so it counts no write. The public context's `from` and `waitUntilOf(c)` go to `redeemInvitation`.

### 2.6 Activity

`ACTIONS` gains `key.redeem`, `key.reuse` and `key.rotate` (and the comments that list the key actions). Key rows keep their
visibility rule.

- `key.redeem`: written as the key's user and key (like `key.connect`), target the key, label `COALESCE(label, prefix)` (the
  new prefix), detail `{ user }`, no message.
- `key.reuse`: written the same way, detail `{ user }`, at most one row per key per hour:
  `… WHERE k.id = ? AND NOT EXISTS (SELECT 1 FROM activity WHERE action = 'key.reuse' AND target_id = ? AND at > ?)` (an hour
  ago). Managers see it in `list_activity`; that is how they learn of a stolen ticket.

### 2.7 The invitation note (`worker/src/core/handover.ts`, still pure)

`HandoverInput` replaces `key` with `invitation: string` (the ticket) and `until: string` (ISO). `KEY_STORAGE_LINE` is exported
from `handover.ts` and is the one text of the storage guidance (reused in §5 and quoted in the reference):

```ts
export const KEY_STORAGE_LINE =
  "Keep keys in the CLI profile (femtocms login saves them there), the OS keychain or an app's secret settings, never in a chat or an AI's memory.";
```

The note, exactly (`<until>` is `until.slice(0, 16).replace("T", " ")`; the Website line only with `website`):

```
You are invited to the femtocms CMS "<site>", as <name> (<role>).
CMS:        <url>
Website:    <website>   (its pages show the CMS content)
Invitation: <ticket>
It is not a key: exchange it once for your own key, by <until> UTC, with what your environment supports:
  - an MCP connector (claude.ai, ChatGPT, Claude Code): add <url>/mcp and paste the invitation on its sign-in page
  - a terminal: npx femtocms login --url <url> --key <ticket>
  - an app or a script: POST <url>/api/keys/redeem with {"invitation": "<ticket>"}
<KEY_STORAGE_LINE>
How to use femtocms (MCP, HTTP API or CLI):
  https://unpkg.com/femtocms@<version>/docs/reference.md
<role line>
Keep this invitation private.
```

### 2.8 `inviteUser` and MCP `invite_user`

`inviteUser` calls `createKey(…, { invitation: true, … })` and builds the note from the ticket and `info.invitation.until`.
Its answer stays `{ user, keyId, invitation }` (the note). In the `invite_user` description, the sentence
`Returns { user, keyId, invitation }: invitation is a short note with the new key for that person; send it only to them.`
becomes
`Returns { user, keyId, invitation }: invitation is a short note with a one-time invitation for that person (not a key: they exchange it once, within 7 days, for their own key); send it only to them.`
and in the `remove_user` description `brings them back with a new key` becomes `brings them back with a new invitation`.

`PEOPLE_NOTE` becomes:

```
invite_user returns invitation, a short note with a one-time invitation: it is not a key, and the person exchanges it once, within 7 days, for their own key (the note says how). Send it only to that person (for example by email with your own tools), never anywhere public, and never exchange it yourself. If they say it was already used and they did not use it, revoke that key (the CLI or the HTTP API) and invite them again. Re-inviting someone gives them a new invitation and never changes their role (update_user does); replace: true also revokes their other keys (on yourself, the key this session is connected with too, so this connection ends). remove_user revokes all of their keys and invitations; invite_user with the same name brings them back. invite_user takes where to limit the new key to some IP ranges or host names.
```

## 3. Your own keys

### 3.1 Who may manage own keys

One helper in `keys.ts`, run first by every own-key operation (rotate, own child, own list, own revoke):

```ts
/** The caller may manage its own keys: a key caller, not a submitter, with a root key. */
export function requireOwnKeyCaller(ctx: Ctx): asserts ctx is Ctx & { key: CallerKey; user: CallerUser };
```

| Case | Answer |
|---|---|
| no key (public or internal) | `401 unauthorized` `Authentication required`, hint `Send the header Authorization: Bearer <API key>.` (today's text) |
| submitter | `403 forbidden` `A form key cannot manage keys`, hint `A submitter key is public. A manager or admin replaces it: femtocms keys create <user> --replace.` |
| a child key (`ctx.key.id !== ctx.key.rootId`) | `403 forbidden` `A child key cannot manage keys`, hint `Use your own key, not an app's: rotate, list and revoke keys and make child keys from a terminal (femtocms keys) or with your own key over the HTTP API. An app connected through an MCP sign-in page holds a child key.` |

`createChildKey` then also refuses a reader: `403 forbidden` `A reader cannot make child keys`, hint
`A reader key is for one server; a manager or admin makes another key for a second one.`

These operations do not call `requireManager` or `requireUnrestrictedKey`: a key with write limits or an expiry may rotate
and make child keys (they cannot widen anything). Every other key operation keeps its rules.

### 3.2 Rules by role

| | submitter | reader | contributor | editor | manager | admin | owner |
|---|---|---|---|---|---|---|---|
| Rotate own key | no | yes | yes | yes | yes | yes | yes |
| Make own child keys | no | no | yes | yes | yes | yes | yes (no limits, as every owner key) |
| List and revoke own keys | no | yes | yes | yes | yes | yes | yes (the last-open-key guard stays) |
| Be invited | no | no | yes | yes | yes | yes (CLI and HTTP only, as today) | no |

Every row needs a root key. Over HTTP a manager or admin keeps today's `GET /api/keys` and `DELETE /api/keys/:id` on everyone in
reach (from a child key too, as today). Over MCP, `list_keys` and `revoke_key` act only on the caller's own keys, for every
role, under §3.1.

### 3.3 Rotation: `rotateKey`

```ts
export async function rotateKey(ctx: Ctx, opts: { revokeChildren?: unknown }): Promise<{
  key: string; info: KeyInfo; children: { kept: number; revoked: number };
}>;
```

- `requireOwnKeyCaller`. `revokeChildren` other than `undefined`, `true`, `false` → `422 validation_failed`, path
  `revokeChildren`, message `revokeChildren must be true or false`, expected `boolean`.
- `CallerKey` gains `hash?: string` (the SHA-256 the request authenticated with), set by `keyCtx` from the hash `callerCtx` and
  `keyCaller` already hold. No hash → `401` as no key.
- One batch:
  1. `UPDATE keys SET hash = ?new, prefix = ?newPrefix WHERE id = ? AND hash = ?old AND revoked_at IS NULL AND parent_key_id IS NULL AND ticket_until IS NULL AND user_id IN (SELECT id FROM users WHERE removed_at IS NULL)`
  2. the `key.rotate` row via `logSelect` (the caller's message), guarded by `changes() = 1`, target the key, label
     `COALESCE(k.label, k.prefix)` (the new prefix), detail `{ user, kept, revoked }`: with `revokeChildren`, `kept` 0 and
     `revoked` the number of open children; without, `kept` that number and `revoked` 0.
  3. only with `revokeChildren`: `UPDATE keys SET revoked_at = ? WHERE parent_key_id = ? AND revoked_at IS NULL AND EXISTS (SELECT 1 FROM keys WHERE id = ? AND hash = ?new)`
- No change → `409 conflict` `Key "<id>" changed while this ran`, hint
  `It was rotated or revoked meanwhile. If you did not do that, ask a manager or admin to revoke it.`
- Answer `{ key, info, children: { kept, revoked } }`. Id, label, `createdAt`, expiry, limits, counters, where rule and children
  (unless revoked) stay. The old secret gives `401 Invalid API key` from the next request.

**HTTP:** `POST /api/keys/rotate`, body optional, `assertKnownKeys(body, ["revokeChildren"])`, answer `200`. It is a counted
write, and `Femtocms-Message` is recorded on `key.rotate`.

### 3.4 Own list and own revoke

- `listOwnKeys(ctx)`: `requireOwnKeyCaller`, then the caller's user's keys, newest first, revoked ones too (root keys, own child
  keys, app keys, pending invitations), with the usual `SELECT`.
- `listKeys(ctx, userRef?)`: a manager or admin → today's behaviour. Anyone else → `requireOwnKeyCaller`; a `userRef` that is
  not the caller (unknown users included, so names are not revealed) → `403 forbidden` `You can list only your own keys`, hint
  `Leave the user out: keys list shows your own keys. A manager or admin lists other people's.`; then `listOwnKeys`.
- `revokeOwnKey(ctx, id)`: `requireOwnKeyCaller`; a key that does not exist or is not the caller's user's → `404` (today's
  `Key "<id>" not found`); a revoked key answers as is (idempotent). Otherwise the same batch as `revokeKey` (children revoked
  with it, the owner's last-open-key guard, the `key.revoke` row) with `user_id = <caller>` in place of the reach condition.
  Factor the batch out of `revokeKey` rather than copying it.
- `revokeKey(ctx, id)`: a manager or admin → today's behaviour; anyone else → `revokeOwnKey`.
- `GET /api/keys` and `DELETE /api/keys/:id` keep their routes and call `listKeys` / `revokeKey`.

### 3.5 Own child keys: `createChildKey`

```ts
export async function createChildKey(
  ctx: Ctx, body: { label?: unknown; expiresAt?: unknown; where?: unknown; limits?: unknown },
): Promise<{ key: string; info: KeyInfo }>;
```

Checks, in this order, before anything is written:

| Case | Answer |
|---|---|
| §3.1, then a reader | as §3.1 |
| `limits` given (any value) | `400 bad_request` `A child key shares its parent's write limits`, hint `Leave limits out: the child's writes count against your key's limits. For limits of its own, ask a manager or admin for a separate key.` |
| `label` missing, null or empty after trimming | `422 validation_failed`, path `label`, message `label is required: name the app that will use the key`, expected `string` |
| `label` otherwise invalid | `checkedKeyLabel`'s issue, as today |
| `expiresAt` invalid | `checkedExpiry`'s issue, as today |
| `expiresAt` later than the parent's | `403 forbidden` `A child key cannot outlive its parent`, hint `Give an expiry on or before <parent expiresAt>, or leave it out to copy your key's.` |
| `where` invalid | `parseWhere`'s issues |
| `where` not within the parent's rule | `403 forbidden` with the 0.32.0 text (`assertWithinCaller`) |

- `expiresAt` left out → the parent's (null for none). `where` left out or `null` → no own rule (the parent's still applies).
- One batch: the INSERT, then the `key.create` row via `logSelect` (target the child, label the child's label, detail
  `{ user, parent: "<parent id>" }` plus `where` when it has one), guarded by `changes() = 1`, then nothing else:
  ```sql
  INSERT INTO keys (id, user_id, hash, prefix, label, created_at, parent_key_id, client_id, expires_at, limits, where_rule)
  SELECT ?, u.id, ?, ?, ?, ?, k.id, NULL, COALESCE(?, k.expires_at), k.limits, ? FROM keys k JOIN users u ON u.id = k.user_id
  WHERE k.id = ? AND k.parent_key_id IS NULL AND k.revoked_at IS NULL AND k.ticket_until IS NULL AND u.removed_at IS NULL
    AND u.role NOT IN ('reader', 'submitter') AND (k.expires_at IS NULL OR k.expires_at > ?)
  ```
- No row inserted → `409 conflict` `Key "<parent id>" changed while this ran`, hint `Try again.`
- Answer `{ key, info }` (`info.parentKeyId` set, `clientId` null).

**HTTP:** `POST /api/keys`, a JSON object body (`jsonObject`), `assertKnownKeys(body, ["label", "expiresAt", "where", "limits"])`
(`limits` is taken only to be refused with the text above), answer `201`. A counted write; the message goes on `key.create`.

### 3.6 A child's own where rule, checked with its parent's

- `keyStatement` adds `CASE WHEN k.parent_key_id IS NULL THEN NULL ELSE k.where_rule END AS own_where` (an app key stores NULL).
  `Caller`, `findActiveKey`'s answer and `CallerKey` gain `ownWhere: WhereRule | null` (`CallerKey.ownWhere?`, absent = null).
  `where` stays the rule that applies from the root (the parent's for a child).
- `assertKeyPlace` refuses when either rule does not allow `from`; the `key_where` hint names the kinds of the rule that refused
  (the parent's first). The refusal record is unchanged.
- `whereForNewKey`: left out → `ctx.key.ownWhere ?? ctx.key.where`; given or copied, the rule must lie within both
  (`assertWithinCaller` checks `where` and `ownWhere`). This matters only for a manager's own child key making keys for others.
- `KeyInfo.where` becomes **the key's own stored rule**: a root key's rule, a child's own rule, `null` when the child has none
  (it still follows its parent's). The list `SELECT` reads `k.where_rule` and drops the join on the parent.
- `updateKeyWhere` on a child: an app key keeps today's answer; an own child key gets `400 bad_request`
  `A child key's own rule is set when it is made`, hint
  `Make a new child key with the rule you want (femtocms keys create --child --label <app> --ip/--host) and revoke this one. Its parent's rule applies too: femtocms keys update <parent id> (HTTP: PATCH /api/keys/<parent id>).`

### 3.7 Unchanged

Revoking a parent revokes all its children (both kinds) in the same batch. Limits are counted at the root
(`COALESCE(parent_key_id, id)`); a child stores a copy of its parent's limits, which never change. Child keys are not exported.
The owner's one-open-key rules hold: rotation keeps the row, and an open child implies an open parent.

## 4. The OAuth sign-in page

`POST /oauth/authorize` (after `checkRequest` and the cancel branch):

- **A pasted invitation** (`TICKET_RE`): `redeemInvitation(publicCtx with from, ticket, waitUntilOf(c), { mcp: true })`. A
  refusal shows the consent page again with:

  | Error | Page text |
  |---|---|
  | `unauthorized` | `That invitation is not valid.` |
  | `key_expired` | `This invitation has expired. Ask whoever invited you for a new one.` |
  | `conflict` | `This invitation has already been used. If you exchanged it yourself, paste the key you got instead. If not, tell whoever invited you now.` |
  | `key_where` | `This invitation cannot be used from here.` |
  | `forbidden` | the error's message (§2.5 step 6: today's reader and submitter texts) |

  On success, the show-once page (status 200, `PAGE_HEADERS`), from `renderKeyPage` in `oauth/page.ts`, escaped like the rest:

  ```
  <h1>Your femtocms key</h1>
  <p>Your invitation is now your own key for <site>, as <name>. It is shown only this once: save it now in a password manager or the OS keychain, never in a chat or an AI's memory.</p>
  <label for="newkey">Your key</label>
  <input type="text" id="newkey" readonly value="<key>" autocomplete="off" spellcheck="false">
  <p><client name> does not get this key: when you continue, it gets a key of its own.</p>
  <form method="post" action="/oauth/authorize"> <hidden OAuth fields> <input type="hidden" name="key" value="<key>">
    <button name="action" value="connect">Continue to <client name></button> <button name="action" value="cancel">Cancel</button>
  </form>
  ```

  Continue is the ordinary key path below: the code (60 s) is made only then, and `key.connect` follows `key.redeem`. The CSS
  styles `input[type=text]` like the password field.
- **A pasted key** (`KEY_RE`): as today (found → expiry → place, now with both rules), then **a child key**
  (`parentKeyId !== null`) → `Paste your own key, not an app's key.`, then the role checks. The code's `parent_key_id` is the
  key's own id (the `parentKeyId ?? keyId` sibling path goes).
- Anything else: `That key is not valid.` (today).
- The consent page's label becomes `femtocms key or invitation`.

## 5. MCP

### 5.1 Tools

`registerKeyTools(server, ctx)` registers four tools for every MCP role (contributor, editor, manager, admin). They call the
same core functions as the HTTP API (`listOwnKeys`, `revokeOwnKey`, `rotateKey`, `createChildKey`) with the session's ctx (not
`viaMcp`), so they refuse with the same errors; writes go through `registerWrite` and `counted(ctx, 1, …)`.

| Tool | Arguments | Answer | Annotations |
|---|---|---|---|
| `list_keys` | none | `{ items }` | `READ` |
| `revoke_key` | `id` | `KeyInfo` | `DESTRUCTIVE` |
| `rotate_key` | `revokeChildren?` (boolean) | `{ key, info, children }` | `DESTRUCTIVE` |
| `create_child_key` | `label`, `expiresAt?`, `where?` (the `invite_user` shape) | `{ key, info }` | `WRITE` |

Descriptions, exactly:

- `list_keys`: `List your own keys, newest first, revoked ones too: your key, the child keys you made for apps, the keys apps got through a sign-in page, and invitations made for you that are not used yet. Shows each key's prefix, never the key. Works only when this session uses your own key: a session connected through a sign-in page holds a child key and gets forbidden. Other people's keys are managed with the CLI or the HTTP API.`
- `revoke_key`: `Revoke one of your own keys (k_...; list_keys shows them), and its child keys with it. Revoking the key this session uses ends this connection. Works only when this session uses your own key (a child key gets forbidden). Other people's keys are managed with the CLI or the HTTP API.`
  `id`: `The key's id (k_...).`
- `rotate_key`: `Give the key this session uses a new secret: the same id, label, expiry, limits and where rule; the old secret stops working at once. The new key is returned only this once: put it into your own connection settings right away (the MCP client's Authorization header, or femtocms login), tell the person, and never repeat it in a reply or write it into your memory; until then this connection fails. Works only when this session uses your own key: a session connected through a sign-in page holds a child key and gets forbidden (there, the person runs femtocms keys rotate in a terminal).`
  `revokeChildren`: `true also revokes every child key of this key, in the same step: use it when the key may have leaked, since whoever had it could have made child keys. Default false (they are kept).`
- `create_child_key`: `Make a child key of the key this session uses, for one app that sends a key in a header (a server, a script). It acts as you, shares your key's write limits, ends no later than your key, and is revoked with it. The key is returned only this once: put it straight into the app's secret settings, and never repeat it in a reply or write it into your memory. Works only when this session uses your own key (a child key gets forbidden); a reader cannot make child keys.`
  `label`: `Names the app that will use the key, e.g. "muse-server" (at most 64 characters). Required.`
  `expiresAt`: `When the child key stops working: a date (ends that UTC day) or a date-time with a zone, no later than your key's expiry. Leave out to copy your key's.`
  `where`: `Where the child key may be used from, inside your key's rule: { ip: [...], host: [...] } (each optional). Leave out to follow your key's rule alone.`

The tool list depends only on the role (every MCP role gets all four, with the same texts), so the tools/list cache key
`[role, scoped, caps]` stays complete; nothing new enters it.

### 5.2 Instructions

- `KEYS_NOTE`, pushed for every role right before `MESSAGE_NOTE`:
  ```
  Keys: Keep keys in the CLI profile (femtocms login saves them there), the OS keychain or an app's secret settings, never in a chat or an AI's memory. Never repeat a key or an invitation in a reply. rotate_key, create_child_key, list_keys and revoke_key act on your own keys, and only when this session uses your own key, not a child key (a session connected through a sign-in page holds a child key). An invitation (fcmsi_...) is not a key: the person it was made for exchanges it once (npx femtocms login --url <site> --key <invitation>, a connector's sign-in page, or POST /api/keys/redeem).
  ```
  Built as `` `Keys: ${KEY_STORAGE_LINE} Never repeat …` `` so the storage line has one source.
- The non-admin "You can" list gains, after the media lines:
  `- rotate your own key, make child keys for apps, and list and revoke your own keys (rotate_key, create_child_key, list_keys, revoke_key)`
- The admin line `Listing and revoking single keys, and the rebuild webhook, are in the CLI and the HTTP API.` becomes
  `Other people's keys (listing them, revoking one) and the rebuild webhook are in the CLI and the HTTP API.`
- `PEOPLE_NOTE` per §2.8. The `buildMcpServer` comment says key tools act on the caller's own keys only.

## 6. CLI

### 6.1 `FemtoClient`

The constructor's `key` may be `null`: no `Authorization` header is sent (for `POST /api/keys/redeem`). Profiles still require a key.

### 6.2 `femtocms login` with an invitation

`--key <key>` help: `API key (fcms_...) or invitation (fcmsi_...): an invitation is exchanged once for your own key, which is saved and never shown`.
When the value matches `TICKET_RE`, after today's URL, name and header checks:

1. Write the config back unchanged (`saveConfig(loadConfig())`) to prove it can be written; a failure stops before the exchange.
2. `POST /api/keys/redeem` with `{ invitation }`, the given headers, no key and no message.
3. Save the profile with the new key at once (the same profile logic as today, `site` kept only by `isSameWorker`).
4. `GET /api/me` with the new key.
5. Print today's output; human text starts with `Exchanged the invitation for your own key, saved in profile <name> (it is not shown).`;
   `--json` adds `redeemed: true`. Never the key. If step 4 fails, the error says
   `The invitation was exchanged and the key saved in profile <name>, but GET /api/me failed: <message>` (the key works; nothing is lost).

### 6.3 `femtocms keys create`

`keys create [user]` gains `--child`. Checks before any request, in this order (each an `Error` with this text):

| Case | Text |
|---|---|
| `--child` with a user | `--child makes a key of your own: leave out <user>` |
| `--child` with `--invite`, `--replace`, `--limit` or `--website` | `--<flag> cannot be combined with --child` (the first one present, in that order) |
| `--child` without `--label` | `--child needs --label <app>: name the app that will use the key` |
| no user and no `--child` | `Give <user>, or --child for a key of your own` |

- `--child`: `POST /api/keys` with `label`, `expiresAt` (durations as today) and `where` (`--ip`/`--host`). Human output:
  `<key>\nid: <id>  child of: <parentKeyId>\nPaste it into the app's secret settings now; it will not be shown again`. JSON `{ key, info }`.
- `--invite`: the body gains `invitation: true`; the answer is `{ invitation, info }`. The note is built from the ticket and
  `info.invitation.until`. The result and `--json` are `{ info, invitation }` (the note); there is no `key`. The 0.32.0
  `revokeUnruled` guard stays for plain keys (a 0.32 Worker refuses `invitation` as an unknown property, so no ticket path needs it).
- Option help: `--invite` `Print a short invitation for the person (CMS URL, a one-time invitation they exchange for their own key within 7 days, a link to the docs, role) instead of a key`;
  `--child` `Make a child key of your own key for one app (needs --label): it shares your key's write limits, ends no later than it, and is revoked with it`.
  The command description: `Create a key for an existing user, or with --child a child key of your own (a key is shown only once)`.

### 6.4 `femtocms keys rotate`

`keys rotate [--revoke-children] [-m]`. `--revoke-children` help:
`Also revoke every child key of this key: use it when the key may have leaked (whoever had it could have made child keys)`.
Description: `Give your key a new secret and save it in the profile (the old one stops at once); child keys are kept unless --revoke-children`.

1. The connection: `env` → `The key comes from FEMTOCMS_KEY, so the CLI cannot save a new one: rotate with a saved profile (femtocms login), or call POST /api/keys/rotate and store the key yourself`;
   `local` → `The local site's owner key belongs to femtocms dev and is not rotated`.
2. Write the config back unchanged to prove it can be written.
3. `POST /api/keys/rotate` (with `revokeChildren: true` only when the flag is given; `-m` as for any write).
4. Load the config again, set that profile's `key`, save. If saving fails:
   `The key was rotated, but saving it in profile <name> failed (<message>): the old key no longer works. Ask a manager or admin for a new key (the owner: femtocms deploy --new-owner-key)`.
5. Human: `Rotated <id>: new key <prefix>... saved in profile <name>; <n> child keys kept` (or `revoked`; `1 child key`).
   JSON: `{ profile, id, keyPrefix, children: { kept, revoked } }`. Never the key.

### 6.5 `keys list`, `keys revoke`, the group

- `state` column: `revoked`, else `invited` (pending, `until` in the future), `invite expired` (pending, `until` passed), else `active`.
- `where` column: a root key as today; a child: its own rule then ` +parent`, or `(parent)` when it has none.
- `KeyInfo` type gains `invitation`; `where` is documented as the key's own rule.
- The `keys` group description: `Manage API keys. Anyone but a submitter rotates, lists and revokes their own keys; managers and admins manage everyone's`.
  `list [user]`: `List your own keys (a manager or admin: every key, or the keys of one user)`.
  `revoke <id>`: `Revoke an API key and its child keys (your own; a manager or admin: anyone's in reach). The owner's last active key cannot be revoked`.

## 7. Docs, CHANGELOG, upgrade notes, version

### 7.1 reference.md

- **Users and roles** table: a row `Rotate, list and revoke your own keys; make child keys` (reader: all but child keys;
  submitter: none). The onboarding paragraph and its example note: the new note (§2.7) and "a one-time invitation".
- **Key expiry and write limits**: the paragraph on keys with limits or an expiry says rotation and own child keys are allowed.
- A new `#### Your own keys` section under Users and roles: rotate (`--revoke-children` for a possible leak), child keys,
  list and revoke, the root-key rule, the role table of §3.2, and `#### Where keys live` with `KEY_STORAGE_LINE` verbatim.
- **Invitations**: making, exchanging (the three ways), 7 days, used once, `key.reuse`, the owner cannot be invited, notes made
  before 0.33.0 hold real keys.
- **From build to handover**: "mails the invitation (it works once, within 7 days)".
- **Connect claude.ai or ChatGPT (OAuth)**: paste a key or an invitation; the show-once page; child keys are refused (replaces
  the sibling sentence); anyone lists and revokes their own keys.
- **CLI**, **HTTP API** (`POST /api/keys`, `POST /api/keys/rotate`, `POST /api/keys/redeem`, own `GET`/`DELETE`), **MCP tools**
  (a Keys row; the sentence on listing and revoking keys), **Activity log** (`key.redeem`, `key.reuse`, `key.rotate`),
  **Database version** 17, **Security notes** (tickets, rotation, where keys live).
- `KeyInfo.where` is the key's own rule; a child also follows its parent's.

**README**: the onboarding lines and the invite comment say "a one-time invitation"; one line on `keys rotate`.

### 7.2 CHANGELOG `## 0.33.0 (2026-12-20)`

Intro, then `### Action needed` (bullets identical to the upgrade notes), `### Changed`, `### Added`, `### Decisions`.

`### Action needed` (exactly these five, in this order):

1. `Run femtocms upgrade (database version 17), and upgrade the CLI with the Worker: an older CLI's keys create --invite still prints a note with a working key.`
2. `Invitation notes sent before 0.33.0 hold working keys. Where one may still sit in a mailbox or chat, revoke that key (femtocms keys list <user>, then femtocms keys revoke <id>) and invite the person again: a new invitation works once, within 7 days.`
3. `Invitations now hold a one-time ticket (fcmsi_...), not a key. Scripts that read a key out of an invitation note, or out of POST /api/users/<user>/keys with invitation, must exchange the ticket first (POST /api/keys/redeem).`
4. `The MCP sign-in page now refuses child keys: paste your own key (pasting an app's key made another app key).`
5. `KeyInfo.where of a child key is now its own rule (null when it only follows its parent's; it showed the parent's), and GET /api/keys and DELETE /api/keys/:id now answer readers, contributors and editors with their own keys instead of 403. Check scripts that read either.`

`### Changed`: invitations are tickets; the sign-in page refuses child keys and takes invitations; `GET`/`DELETE /api/keys`
for everyone but submitters; `KeyInfo.where`; the note's text; `keys list` states. `### Added`: `keys rotate` /
`POST /api/keys/rotate` (`--revoke-children`); `keys create --child` / `POST /api/keys`; `POST /api/keys/redeem`;
`login --key fcmsi_…`; MCP `rotate_key`, `create_child_key`, `list_keys`, `revoke_key`; `KEYS_NOTE`; `KeyInfo.invitation`;
activity `key.redeem`, `key.reuse`, `key.rotate`; migration `0015_v17.sql`. `### Decisions`: a pending row, not a table;
in-place swaps for exchange and rotation (ids, children, counters stay); tickets have their own prefix so they never
authenticate; a reused ticket is logged, not revoked; child keys share the parent's limits; children kept on rotation unless
asked; only root keys manage own keys; one rule set for CLI, HTTP and MCP; no exchange tool over MCP (any AI can call the
HTTP route); child keys and pending invitations are not exported.

### 7.3 Upgrade notes, version

`cli/assets/upgrade-notes.json` gains five `0.33.0` notes, texts identical to §7.2's Action needed, `render: false`,
`php: false`. `package.json` and `package-lock.json` (root `version` and `packages[""].version`) and the version test: 0.33.0.

## 8. Tests (worker vitest unless noted)

| Area | Cases |
|---|---|
| Migration | v16 → v17 (`migrations.test.ts`), the CLI local runner's list |
| Tickets | `invitation: true` makes a pending row with no `key` in the answer; `KeyInfo.invitation` pending/used/null; `ticket_until` is 7 days, or the key's expiry when sooner; the owner, a reader and a submitter are refused before anything is written; `invitation: "yes"` is `422`; a ticket as bearer on `/api`, `/mcp` and `/media` is `401` with the text and makes no D1 call; export leaves pending rows out and never has ticket columns; `users remove` revokes a pending row |
| Redeem | `201 {key, info}` with `no-store`, same id, label, expiry, limits and where; the key works and the ticket no longer does; a second exchange is `409` with the key id in the hint and one `key.reuse` row, and a third within the hour adds none; expired `401 key_expired`; revoked, unknown, removed user `401 Invalid invitation`; outside the where rule `403 key_where` and the ticket still works from inside; two concurrent exchanges: exactly one `201`; `Authorization` → `400`; `Femtocms-Message` → `400`; extra property and malformed ticket `422`; `key.redeem` row as the key's user |
| Note | `cli/test/handover.test.ts`: the exact text, with and without website |
| Rotate | old secret `401` at once, new works; id, label, expiry, limits, where, counters and children kept; `revokeChildren` revokes them in the same request and the log says so; a child key (app and own) `403`; a submitter `403`; a reader may; a key with limits or an expiry may; concurrent rotations: one `200`, one `409`; `key.rotate` row with the message; `revokeChildren: "x"` `422` |
| Child keys | label required; `limits` refused; expiry copied, earlier allowed, later `403`; where inside the parent's allowed, wider `403`; the child is refused outside its own rule and outside the parent's live rule (change the parent's after); a child cannot rotate, list, revoke or make children; revoked with its parent; revocable alone; its writes count against the parent's limits; `connection` in the log is its label; reader and submitter refused; a key with limits or an expiry may make one; `PATCH` on an own child gets the new text |
| Own list / revoke | a contributor, editor and reader list only their own keys (pending invitations included); `?user=other` and unknown `403`; revoking another's key `404`; own revoke cascades; a manager over HTTP keeps everyone in reach |
| OAuth | a ticket shows the show-once page (key present once, `no-store`, CSP) and Continue gives the code; used, expired, invalid and fenced tickets show their texts and a used one adds `key.reuse`; a reader's ticket is refused before exchange; a child key pasted is refused; the code's parent is the pasted key |
| MCP | every MCP role has the four tools; over an app key each refuses with the HTTP error; with a root key (header) `rotate_key` returns a key and the old one stops; `create_child_key`, `list_keys`, `revoke_key` act on own keys only (a manager cannot revoke another's key through `revoke_key`); `KEYS_NOTE` in every role's instructions; `PEOPLE_NOTE` text; `mcp-tool-list.test.ts` stays green |
| CLI (`cli/test`) | `login` with a ticket exchanges, saves, prints only the prefix (`--json` too), never the key; an unwritable config makes no exchange; `keys create --child` flag errors and output; `--invite` note uses the ticket and sends `invitation: true`; `keys rotate` saves to the profile and refuses `env` and `local` before any request; `--revoke-children` sends the field; save failure text; list `state` and `where` columns |
| Notes | `cli/test/upgrade-notes.test.ts` (notes match the CHANGELOG) |

## 9. Real-Cloudflare checks (after implementation; not done here)

1. Migration v16 → v17 on a real D1 (two `ALTER`s and the partial unique index).
2. claude.ai and ChatGPT connectors: paste an invitation, see the show-once page, Continue, the connector works; a reused
   ticket shows the used text and a `key.reuse` row; a child key pasted is refused. Claude Code through the same page.
3. `npx femtocms login --url <real> --key fcmsi_…`, then `keys rotate`, `keys rotate --revoke-children`, `keys create --child`,
   the child with `curl`.
4. An exchange from outside an invited key's where rule is `403` and leaves the ticket usable from inside.
5. MCP over a header key: `rotate_key` and `create_child_key`; over OAuth: both `403`.
