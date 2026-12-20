# femtocms 0.32.0 design: where a key may be used from, and CLI profile headers

Against main d2b129a (0.31.0 released, database version 15). Source: the owner-reviewed draft (design0320), verified against
the code, with the owner's decisions applied. Owner decisions (binding):

1. A key may carry a **where rule**: IP ranges (read from `CF-Connecting-IP`, IPv4/IPv6 CIDR) and host names (the request
   URL's host). Every kind the rule has must match; any value within a kind is enough. Mistaken input is refused, never
   dropped. A request without a usable IP header is refused by an IP rule. A refusal is `403 key_where`, whose hint shows
   only the caller's own IP and host. It is checked before the message check and before write limits (it uses none).
2. Storage `keys.where_rule` (JSON) and `keys.refused_at`, database version 16, migration `0014_v16.sql`. A connection
   (OAuth child) key reads its parent's rule at every request.
3. `PATCH /api/keys/:id` and `femtocms keys update <id> --ip/--host/--anywhere` change only the rule. `keys create --ip/--host`.
   MCP `invite_user` takes `where`. `keys list` shows `where` and `refused`. Export and import carry the rule.
   No `CF-Worker` kind (the docs name the WAF alternative in one line).
4. Q1 = A: a key with a rule may create keys; the new key inherits or narrows the rule, never wider (wider is refused).
5. Q2 = A: `refusedAt` on the key, plus at most one `key.refuse` activity row per key per hour (key rows stay manager+).
6. Q3 = A: owner keys may have a rule; the recovery is `femtocms deploy --new-owner-key`.
7. Q4 = B: **no `Femtocms-Key` header.** Keys travel in `Authorization: Bearer` only. The Access path is documented as a
   separate admin hostname behind Cloudflare Access, a key with `--host`, and the Access service token sent as CLI profile
   headers. Apps that cannot add headers cannot pass Access. Access device-flow login is out of scope.
8. CLI profile headers: `login --header "Name: value"` (repeatable) and `FEMTOCMS_HEADERS` (JSON), sent on every CLI request
   and same-site file download only; only header names are ever printed; `Authorization` and other reserved names refused.
9. Holes fixed: `deploy` keeps the profile's headers and custom URL and stops on `key_where` unless `--new-owner-key`;
   the key routes refuse unknown properties; a 0.32.0 CLI that gets a key without its rule from an older Worker revokes it
   at once and stops; the docs say the local site lets a client fake `CF-Connecting-IP`.
10. Version 0.32.0, CHANGELOG `## 0.32.0 (2026-12-20)`, action-needed notes in `cli/assets/upgrade-notes.json`.

Philosophy: very small, remove before add; never silently ignore a mistaken input; refinement over compatibility (pre-1.0).
Words: "data" not "db", "HTTP API" not REST, "database version".

Out of scope: `Femtocms-Key`, verifying the Access JWT, `CF-Worker` zones, service-binding entrypoints, alerting on
`key.refuse`, Access device-flow login, changing a key's label, expiry or limits after creation (rotate with `--replace`),
headers in the PHP renderer or `femtocms/render`.

---

## 1. Data: migration `0014_v16.sql`, database version 16

```sql
-- Schema 16 (femtocms 0.32.0): where a key may be used from. where_rule is JSON {"ip": [...], "host": [...]} (each kind
-- optional, at least one; NULL: anywhere). A connection key (parent_key_id set) keeps NULL and follows its parent's rule.
-- refused_at is the last time the key was refused for being used from elsewhere (written at most once an hour).
ALTER TABLE keys ADD COLUMN where_rule TEXT;
ALTER TABLE keys ADD COLUMN refused_at TEXT;
UPDATE settings SET value = '16' WHERE key = 'schema_version';
```

- `SCHEMA_VERSION = 16` in `worker/src/core/schema.ts` and its comment. Every list of migration files (grep `0013_v15` in
  `worker/`, `cli/`, tests) gains `0014_v16.sql`. No back-fill, no index (a key is read by its hash).
- Stored JSON: kinds in the order `ip`, `host`, only the kinds given, values normalized (§2) in the order given.
- `refused_at` is bookkeeping: never exported, never imported.

## 2. The rule: `worker/src/core/where.ts` (pure, no D1, no Ctx)

```ts
export interface WhereRule { ip?: string[]; host?: string[] }
export interface From { ip: string | null; host: string }   // ip: canonical text, null when the header is missing or unreadable
export const WHERE_MAX = 20;
export const WORKERS_EGRESS = "2a06:98c0:3600::103";
export function parseWhere(raw: unknown, path?: string): WhereRule | null;  // path default "where"; throws validation_failed with every issue
export function fromRequest(ipHeader: string | null | undefined, url: string): From;
export function allows(rule: WhereRule | null, from: From): boolean;
export function within(child: WhereRule | null, parent: WhereRule | null): boolean;
export function whereKinds(rule: WhereRule): string;  // "IP ranges" | "host names" | "IP ranges and host names"
```

The server is the one place that checks a rule; the CLI sends what it is given.

### 2.1 Parsing (`parseWhere`)

`undefined` is not handled here (callers decide what "not given" means). `null` returns `null` (anywhere). Every problem is
an issue (`validation_failed`, message `Invalid where`); all issues are collected, nothing is dropped.

| Input | Issue path | Issue message (exact) |
|---|---|---|
| not an object and not `null` | `where` | `where must be an object with ip and/or host, or null for anywhere` (expected `{ ip?: string[], host?: string[] } \| null`) |
| `{}` | `where` | `where needs ip or host (or null for anywhere)` |
| a kind other than `ip`, `host` | `where.<kind>` | `unknown property` (expected `ip, host`) |
| `ip` not an array, empty, or more than 20 | `where.ip` | `ip must be a list of 1 to 20 IP addresses or ranges` |
| `host` not an array, empty, or more than 20 | `where.host` | `host must be a list of 1 to 20 host names` |
| an ip value that is not a string or not an address/CIDR | `where.ip[i]` | `Not an IP address or range (such as 203.0.113.0/24 or 2001:db8::/32)` |
| an ip value with a zone (`fe80::1%eth0`) | `where.ip[i]` | `An IP range has no zone (the part after %)` |
| host bits set (`203.0.113.7/24`) | `where.ip[i]` | `203.0.113.7/24 has bits set after the prefix; did you mean 203.0.113.0/24?` (the given text and the masked network) |
| `/0` (either family) | `where.ip[i]` | `/0 is every address; leave ip out to allow any address` |
| a range that contains `2a06:98c0:3600::103` | `where.ip[i]` | `This range holds 2a06:98c0:3600::103, the address every Worker on Cloudflare calls from, so it would let all of them in` |
| a duplicate after normalization | `where.ip[i]` / `where.host[i]` | `Same as where.ip[j]` / `Same as where.host[j]` (j = the first index) |
| a host value that is not a string, or holds a scheme, port, path, query, `@`, `*`, whitespace, or an empty label (`a..b`, a trailing dot) | `where.host[i]` | `Not a host name; did you mean admin.example.com?` when `new URL(value)` (or `new URL("http://" + value)`) yields a hostname that would be accepted, else `Not a host name (such as admin.example.com)` |
| a host value that is an IP literal (`203.0.113.7`, `[2001:db8::1]`) | `where.host[i]` | `An IP address goes in ip, not host` |

Rules:
- **IPv4:** four decimal octets 0–255, no leading zeros (`010.0.0.1` is refused as not an address), optional `/0`–`/32`
  (none = `/32`). **IPv6:** RFC 4291 text (one `::`, 1–4 hex digits per group, an embedded IPv4 tail allowed), optional
  `/0`–`/128` (none = `/128`). Stored in canonical text: IPv4 dotted; IPv6 RFC 5952 (lower case, no leading zeros, the
  longest run of two or more zero groups compressed, the first on a tie). A single address is stored without a prefix
  (`203.0.113.7`, `2001:db8::1`); a range always with its prefix.
- **IPv4-mapped IPv6** (`::ffff:a.b.c.d` with prefix 96–128) is stored as the IPv4 address/range (prefix minus 96).
  A mapped range with a prefix under 96 is `Not an IP address or range (...)`.
- **Hosts:** lower-cased; an IDN is turned into punycode the way `new URL` does. Each label 1–63 characters of
  `[a-z0-9-]`, not starting or ending with `-`; at most 253 characters. A single label (`localhost`) is allowed.

### 2.2 Where a request comes from (`fromRequest`)

`ip` = the `CF-Connecting-IP` header parsed as one address (no prefix; IPv4-mapped IPv6 becomes IPv4), in canonical text;
`null` when the header is missing or does not parse. `CF-Connecting-IPv6` is never read (a client can send it on a zone
without Pseudo IPv4). `host` = `new URL(url).hostname` (already lower case and punycode, no port).

### 2.3 Matching (`allows`) and narrowing (`within`)

- `allows(null, from)` is true. Otherwise every kind the rule has must match (AND), and within a kind any value is enough
  (OR). ip: `from.ip` lies inside one of the ranges (same family; IPv4 and IPv6 never match each other); `from.ip === null`
  fails (closed). host: `from.host` equals one of the hosts.
- `within(child, parent)`: `parent === null` → true; `child === null` → false; otherwise every kind of the parent is in the
  child, and every child value lies inside some parent value of the same kind (the same host; a range of the same family
  whose prefix is at least as long and whose network lies inside the parent range). The child may add kinds.

## 3. Enforcement

### 3.1 Key lookup

`keyStatement` (`worker/src/core/keys.ts`) reads the rule that applies and the refusal time:

```sql
SELECT k.id AS key_id, k.parent_key_id, COALESCE(k.parent_key_id, k.id) AS root_key_id, k.last_used_at, k.refused_at,
  COALESCE(k.label, k.prefix) AS connection, k.expires_at, k.limits,
  CASE WHEN k.parent_key_id IS NULL THEN k.where_rule ELSE p.where_rule END AS where_rule,
  u.id, u.name, u.role, u.collections
FROM keys k JOIN users u ON u.id = k.user_id LEFT JOIN keys p ON p.id = k.parent_key_id
WHERE k.hash = ? AND k.revoked_at IS NULL AND u.removed_at IS NULL
```

`callerFromKeyRow(row, now)` returns `where: WhereRule | null` (parsed JSON) and `refusedAt` with the rest. Its order stays:
no row → `null` (401 `Invalid API key`) · expired → `key_expired`. The place check comes right after, in one helper:

```ts
/** Throws key_where (after scheduling the refusal record) when the key's rule does not allow `from`. */
export function assertKeyPlace(db: D1Database, caller: Caller, from: From, waitUntil?: (p: Promise<unknown>) => void): void;
```

`CallerKey` (`worker/src/core/context.ts`) gains `where: WhereRule | null` (the rule that applies: the parent's for a
connection key). `Ctx` gains `from?: From`, set by `keyCtx` (always, with a key) and by the public context of `callerCtx`.

### 3.2 The refusal

`403`, new error code `key_where` (added to `ErrorCode` and `STATUS` in `worker/src/core/errors.ts`):

- message: `This API key cannot be used from here`
- hint: `` `Seen from IP ${from.ip ?? "(unknown)"} on host ${from.host}. This key may be used only from some ${whereKinds(rule)}: use it from there, or ask a manager or admin.` ``

The hint never shows the allowed values, only the kinds and the caller's own IP and host. Why a code of its own: an AI or a
script must tell "your role cannot" from "wrong place", and `deploy` recognises it (§6.4). It mirrors `key_expired`.

| Path | Order | On refusal |
|---|---|---|
| `/api/*`, `/mcp` (`callerCtx` in `worker/src/http/auth.ts`) | lookup → expired → **place** → `touchKey` → message check → `consumeWrites` | `403 key_where`; no `last_used_at` touch, no write counted |
| `/media/*` (`keyCaller`; it gains the IP header and the URL) | lookup → expired → place | `null`, so the 404 of a missing file, as for every other unusable key; the refusal is recorded |
| OAuth `POST /oauth/authorize` (`worker/src/oauth/routes.ts`) | key format → found → expired → **place** → reader → submitter | consent page error `This key cannot be used from here.`; recorded. `findActiveKey` gains `where` and `refusedAt`. `/oauth/token` takes no key and is not checked; the child is checked at each use |

### 3.3 Recording a refusal

Through `waitUntil`, never awaited, never failing the request (`.catch(() => undefined)`), skipped without `waitUntil`, and
skipped when the row's `refused_at` is less than an hour before now (no statement at all, so refusals cannot become write
load). Otherwise one batch:

1. `UPDATE keys SET refused_at = ? WHERE id = ? AND (refused_at IS NULL OR refused_at < ?)` (now, the key used, now − 1 h).
2. Guarded by `changes() = 1`: one activity row through `INSERT_ACTIVITY` with the key's user and key as the caller
   (as `issueChildKey`'s `key.connect` row does): action `key.refuse`, target `key` / the key used (the child for a
   connection key), label its label or prefix, `collection` NULL, `message` NULL, detail `{"ip": <from.ip or null>, "host": <from.host>}`.
3. `retention(...)` as other inserts do.

`ACTIONS` gains `key.update` and `key.refuse` (area `key.`). They are key rows: managers and admins see them under
today's key-row rule; contributors and editors never do (0.31.0 visibility unchanged).

## 4. Making and changing keys

### 4.1 One rule: never wider than the caller

`whereForNewKey(ctx, raw): WhereRule | null` in `keys.ts`, used by `createKey`, `inviteUser` (before `addUser` writes) and import:
- caller's rule = `ctx.key?.where ?? null`.
- `raw === undefined` → the caller's rule (copied).
- otherwise `parseWhere(raw)`; when `!within(given, callerRule)`: `403 forbidden`
  `A key limited to some places can only make keys limited to the same places or fewer`, hint
  `Leave where out to copy your key's rule, or give IP ranges and host names inside it. A key without a rule can give any.`

`requireUnrestrictedKey` (limits/expiry) stays as it is, for create, invite, import, and now `PATCH` too.

### 4.2 No self-lockout

When the caller has a key and `ctx.from` is set, a change that would leave the request being made unable to continue is
`409 conflict` `This would shut out the request you are making now`, hint
`` `This request comes from IP ${from.ip ?? "(unknown)"} on host ${from.host}, which the new rule does not allow. Include them, or make the change from a place the rule allows.` ``
It applies to: `PATCH` of the caller's own root key (`ctx.key.rootId`), and `createKey` with `replace` for the caller's own
user (which revokes the caller's key), when `!allows(newRule, ctx.from)`.

### 4.3 Create

- `POST /api/users/:user/keys` body takes `where` and **refuses unknown properties** (`assertKnownKeys(body,
  ["replace", "label", "expiresAt", "limits", "where"])`).
- `createKey(ctx, user, { ..., where })`: the rule from §4.1, the self-lockout check of §4.2, then the INSERT stores
  `where_rule`. Owner keys may have a rule (no guard). `key.create` detail gains `where` when the new key has a rule
  (`json_object('user', ..., 'where', json(?))`, only then).
- `KeyInfo` gains `where: WhereRule | null` (for a connection key: its parent's rule) and `refusedAt: string | null`.
  `listKeys`, `fetchKey` and `createKey`'s answer fill them (`SELECT` gains the `LEFT JOIN keys p` of §3.1).
- MCP `invite_user` gains `where` (a strict zod object `{ ip?: string[], host?: string[] }`, so an unknown kind is refused),
  description: `Where the new key may be used from: { ip: ["203.0.113.0/24"], host: ["admin.example.com"] } (each optional; every kind given must match). Leave out for anywhere, or, when your own key has a rule, for the same rule; it can never be wider than yours.`
  `inviteUser` passes it to `whereForNewKey` before `addUser`, then to `createKey`.
  The MCP people note (the instructions text that names `invite_user`) gains the sentence
  `invite_user takes where to limit the new key to some IP ranges or host names.`

### 4.4 Change: `PATCH /api/keys/:id`

Body `{ "where": {...} | null }` → `200` with the `KeyInfo`. `updateKeyWhere(ctx, id, raw)` in `keys.ts`, checks in order:

| Check | Answer |
|---|---|
| `requireManager`, `requireUnrestrictedKey` | as today |
| body has a property other than `where` | `assertKnownKeys(body, ["where"], "Only where changes on a key. For another label, expiry or limits, make a new key (keys create --replace) and revoke this one.")` |
| `where` missing | `validation_failed` issue `where`: `where is required: an object with ip and/or host, or null for anywhere` |
| `where` invalid | `parseWhere`'s issues |
| key not found | `404 not_found` `Key "<id>" not found`, hint `Run keys list to see the keys.` (as revoke) |
| out of reach / owner key by another user | `assertInReach`, `assertOwnerKeyAccess` (as revoke) |
| a connection key | `400 bad_request` `A connection key follows its parent's rule`, hint `` `Change its parent's rule: femtocms keys update ${parentId} (HTTP: PATCH /api/keys/${parentId}).` `` |
| revoked | `409 conflict` `` `Key "${id}" is revoked` ``, hint `A revoked key is never used again, so it needs no rule.` |
| wider than the caller's rule (`null` from a caller with a rule, too) | §4.1's `403 forbidden` |
| shuts out this request | §4.2's `409 conflict` |

Write: one batch, `UPDATE keys SET where_rule = ? WHERE id = ? AND revoked_at IS NULL AND parent_key_id IS NULL AND user_id IN
(in-reach users)`, then guarded by `changes() = 1` a `key.update` row (target the key, label its label or prefix, detail
`{"user": <name>, "where": <new rule or null>}`). The new rule replaces the old one; it never merges. The children follow at
their next request. A refused write (0 changes) re-reads the key and answers as the table says.

`assertOwnerKeyAccess`'s message becomes `Only the owner can create, change or revoke the owner's keys` (hint unchanged).

## 5. Export and import

- `ExportKey` gains `where: WhereRule | null` (root keys only, as now). `refused_at` is never exported.
- Import: a key without `where` (a file from before 0.32.0) is `null`; a given one goes through `parseWhere(raw.where,
  `keys[${i}].where`)` (issues collected like the other key fields). When the importing key has a rule, every key of the
  file with `revokedAt` null must be `within` it, else issue `keys[i].where`
  `Your key is limited to some places, so every active key you import must be limited to the same places or fewer`.
  Nothing is narrowed silently. The INSERT stores `where_rule`.

## 6. CLI

### 6.1 Keys

- `keys create <user>` gains `--ip <range>` (`Allow the key only from this IP address or range (as Cloudflare's CF-Connecting-IP shows it), such as 203.0.113.0/24. Repeat for up to 20`)
  and `--host <name>` (`Allow the key only on this host name, such as admin.example.com. Repeat for up to 20`), both
  repeatable; with either, the body has `where: { ip?, host? }`. Without them, `where` is not sent (the server copies the
  caller's rule, §4.1).
- **Old-Worker guard:** when `--ip`/`--host` was given and the answer has no `where` property (an older Worker ignored it),
  the CLI revokes that key at once (`DELETE /api/keys/<id>`) and throws
  `This site's Worker is older than 0.32.0 and made the key without the --ip/--host rule, so the key was revoked at once. Run femtocms upgrade, then create the key again`.
  The same check runs with `--invite`.
- New `keys update <id>` (`Change where a key may be used from: the rule given replaces the old one (connection keys follow their parent)`),
  options `--ip <range>` and `--host <name>` (repeatable, same help as create), `--anywhere` (`Remove the rule: the key works from anywhere`),
  and `-m`. Sends `PATCH /api/keys/<id>` `{ where }`. Neither given: `Give --ip and/or --host, or --anywhere`. `--anywhere`
  with either: `--anywhere cannot be combined with --ip or --host`. Human output: `Updated: <id> (where: <where column>)`;
  `--json` prints the `KeyInfo`.
- `keys list` columns: `id, user, label, prefix, via, created, last used, expires, limits, where, refused, state`.
  `where`: `-` for none, `(parent)` for a connection key, else `ip <first> +<n-1>; host <first> +<n-1>` (each kind present,
  `+N` only when there are more). `refused`: `refusedAt` or `-`. The CLI's `KeyInfo` type gains `where` and `refusedAt`.

### 6.2 Profile headers

| Item | Design |
|---|---|
| Stored | `Profile.headers?: Record<string, string>` in `config.json` (0600, beside the key). Absent when none. |
| Checked | One checker, `cli/src/headers.ts` `checkHeaders(record, source)`, for `--header`, `FEMTOCMS_HEADERS` and a profile read from the file. At most 20. Errors name the header, never its value. |
| Set | `login --header <"Name: value">` (repeatable; help `Send this header on every request to this site, such as an Access service token (CF-Access-Client-Id: ...). Repeat for more. Only header names are ever printed`). Split at the first `:`; name and value trimmed. Login checks `GET /api/me` with the headers. |
| Env | `FEMTOCMS_HEADERS` (a JSON object of names to string values) is read only with `FEMTOCMS_URL` + `FEMTOCMS_KEY`. Set without both: error. |
| Sent | `FemtoClient` takes `{ url, key, headers? }` and sets the headers on every request (before its own headers). Every place that builds a `FemtoClient` from a Profile or a Connection passes the headers (grep `new FemtoClient` in `cli/src`). Same-site file downloads (export) carry them: a private file with Authorization as now, a public file on the same origin with the headers only. Never sent to another origin. `productionVersion` (upgrade notes) and `savedKeyWorks` take the headers. `waitForVersion` keeps polling workers.dev without them. |
| Printed | `login` human output adds the line `Headers: <names, comma-separated>` when there are any; `--json` always has `headers: [names]`. No value is ever printed, in errors either. |
| Kept by login | When a profile of that name already has `site` (made by deploy) and `GET /api` on the new URL (with the headers) answers `site` equal to `site.workerName`, the new profile keeps `site`; otherwise the profile is saved exactly as given (today's behaviour). So moving a deployed profile behind Access keeps upgrade, deploy and destroy working, and a login to another site under the same name never inherits its Cloudflare details. |

Checker errors (exact; `<Name>` as given):
- no colon in `--header`: `--header must be "Name: value" (no ":" found)`
- bad name (not an RFC 9110 token): `` `The header name "${name}" is not a valid HTTP header name` ``
- reserved (case-insensitive: `Authorization`, `Femtocms-Message`, `Host`, `Content-Type`, `Content-Length`, `Transfer-Encoding`, `Connection`):
  `` `femtocms sets ${name} itself, so it cannot be a profile header` ``; for `Authorization` the message adds ` (the key goes in --key)`.
- empty value, or a value with CR, LF or another control character: `` `The value of the header ${name} is empty or has a line break or control character` ``
- the same name twice (case-insensitive): `` `The header ${name} is given twice` ``
- more than 20: `A profile takes at most 20 headers`
- `FEMTOCMS_HEADERS` not a JSON object of strings: `FEMTOCMS_HEADERS must be a JSON object of header names to string values, such as {"CF-Access-Client-Id":"...","CF-Access-Client-Secret":"..."}`
- `FEMTOCMS_HEADERS` without URL and key: `FEMTOCMS_HEADERS is read only with FEMTOCMS_URL and FEMTOCMS_KEY; set both, or unset FEMTOCMS_HEADERS`
- a profile in the file: the same messages prefixed with `` `The profile "${name}": ` ``

`Authorization` stays refused: the key is the only thing that goes there.

### 6.3 MCP clients

No CLI change. The docs show
`claude mcp add --transport http femtocms https://admin.example.com/mcp --header "Authorization: Bearer <key>" --header "CF-Access-Client-Id: <id>" --header "CF-Access-Client-Secret: <secret>"`.

### 6.4 Deploy

- The saved profile's `url` is kept when it is not on `workers.dev` and `GET /api` there (with the profile headers) answers `site` equal to the Worker name
  (a custom URL the user logged in with; the same check as login's); a `workers.dev`
  URL, or a URL that answers otherwise, is refreshed from the deploy output as now. `headers` are always kept. `site` is written as now.
- The saved-key check (`savedKeyWorks`) runs against that URL with those headers. Outcomes: works as an owner key → reuse;
  `401`, or a key that is not the owner's → register a new owner key (as now); **`403 key_where` → stop** with
  `` `The Worker is deployed, but the saved key of profile "${name}" cannot be used from here: ${hint}. Run femtocms deploy again from a place the key allows, or run femtocms deploy --new-owner-key to register another owner key with no rule (revoke the old one later with femtocms keys revoke).` ``
  (`hint` is the server's hint without its final period; it shows only this computer's IP and host). Another `403` keeps today's behaviour (new owner key).
- New option `--new-owner-key` (`Register a new owner key even when the saved one works, such as when the saved key cannot be used from here; the old keys stay until you revoke them`):
  skips the check and registers a new owner key (no rule), saved in the profile.

## 7. Local dev

No special case: a rule applies at `127.0.0.1` as anywhere. miniflare sets `CF-Connecting-IP` from the socket only when the
client did not send one, so on the local site a client can fake its IP. The reference says so. The local owner key never
has a rule.

## 8. Tests

| Layer | Cases |
|---|---|
| `where.ts` unit (`worker/test/where.test.ts`) | IPv4/IPv6 parse and canonical text (compression, tie, leading zeros, embedded IPv4), single address without prefix, mapped IPv4 (and mapped prefix < 96 refused), leading-zero octet refused, host bits (message with the masked network), `/0` both families, ranges containing the Workers egress (`2a06:98c0::/29`, `2a06:98c0:3600::/48`) refused and `2a06:98c0:3601::/48` accepted, zone, 21 values, duplicates after normalization, hosts (upper case, IDN to punycode, scheme/port/path/`*`/`@`/space with the "did you mean", trailing dot, IP literal, 64-char label), `{}`, unknown kind, non-array, several issues at once; `fromRequest` (missing, garbage, mapped); `allows` AND/OR, families never cross, null ip fails closed; `within` (null cases, extra kinds, prefixes, other family, hosts) |
| Migration | v15 → v16 on a copy; `schemaState`; the migration lists |
| Enforcement (HTTP, `app.request` with `CF-Connecting-IP` set) | allowed and refused on `/api`, `/mcp`, `/media` (404); order unknown < expired < where; a refusal touches nothing and uses no limit (a `1/minute` key still writes after a refusal); a refused request with a bad `Femtocms-Message` still answers `key_where`; hint shows the caller's IP/host and the kinds, never the allowed values; missing IP header with an ip rule → refused, with a host-only rule → allowed; connection key refused by its parent's rule and freed by `PATCH` on the parent; OAuth authorize refusal on the consent page |
| Refusal record | `refused_at` set; one `key.refuse` row per hour per key (a second refusal within the hour writes nothing; after an hour, one more); detail ip/host; visible to a manager, not to an editor |
| Keys | create with `where`; owner key with a rule; inheritance by a restricted creator (no `where` → copied); narrower accepted; wider and `null` refused; unknown body property refused (422); `PATCH` replace / `null` / child / revoked / not found / reach / owner-only / limited caller / self-lockout (own root key, and from a connection key on its parent) / `--replace` self-lockout; `key.create` detail `where`; `key.update` row; list and info show `where` (child: parent's), `refusedAt`; `invite_user` with `where` (valid, invalid → nothing written, wider → nothing written, unknown kind refused) |
| Transfer | round trip of `where`; old file → null; invalid → issues on `keys[i].where`; restricted importer: inside accepted, wider refused, revoked key not checked |
| CLI | `--ip`/`--host` body, repeatable; old-Worker guard revokes and throws (and with `--invite`); `keys update` body, the two flag errors, output; list columns (`-`, `(parent)`, `+N`); `login --header` saved, sent on the `/api/me` check, names only in human and `--json`; every checker error, values never in the message; `FEMTOCMS_HEADERS` (valid, invalid, without URL/key); headers from a profile sent on requests and same-origin downloads, never to another origin; login keeps `site` only when `GET /api` names the same Worker; deploy keeps a custom URL and headers, refreshes a workers.dev URL, stops on `key_where`, `--new-owner-key` registers a key without checking |

## 9. Docs and release notes

- **Reference, Users and roles:** the key has three limits of its own (expiry, write limits, where). New subsection
  **"Where a key may be used from"** after "Key expiry and write limits": the two kinds, AND across kinds and OR within,
  fail closed without an IP, `key_where`, connection keys follow their parent, never wider, no self-lockout, owner keys and
  `deploy --new-owner-key`, `keys update`, the `key.refuse` row, and the local-dev note (§7). Worked examples:
  1. *A fixed-IP server or office:* `keys create site-server --ip 203.0.113.0/24`.
  2. *An admin hostname behind Cloudflare Access:* a custom domain `admin.example.com` on the Worker with an Access app
     (a Service Auth policy and a service token), `keys create <user> --host admin.example.com`, then
     `femtocms login --name admin --url https://admin.example.com --key <key> --header "CF-Access-Client-Id: <id>" --header "CF-Access-Client-Secret: <secret>"`
     (or `FEMTOCMS_HEADERS`), and `claude mcp add ... --header ...` for MCP. Public reads stay on another hostname. Apps
     that cannot add headers (such as claude.ai or ChatGPT connectors) cannot pass Access: give them keys without a host
     rule, limited by expiry and scope. Access device-flow login is not supported.
  - One line: to fence by the calling Worker's zone, write a WAF custom rule on `cf.worker.upstream_zone` in front of a
    custom domain; femtocms does not read `CF-Worker`.
- **Reference, CLI:** `login --header`, `FEMTOCMS_HEADERS`, `keys create --ip/--host`, `keys update`, `deploy --new-owner-key`
  and that deploy keeps a custom URL and headers.
- **Reference, HTTP API:** `PATCH /api/keys/:id`, `where` on create, list and info, `refusedAt`, unknown properties refused on
  the key routes, `key_where` in the error table, `key.update`/`key.refuse` in the activity actions.
- **Security notes:** what a rule does and cannot do (a leak of the server holding both the key and the service token
  gives both; IP rules do nothing for callers on Workers or without a fixed IP; a host rule refuses the key on workers.dev, which femtocms keeps on because deploy and upgrade use it; Pseudo IPv4
  "Overwrite headers" breaks IPv6 rules; the local site can be told any IP). CLI config: headers sit beside the key in the 0600 file.
- **README:** one clause where key limits are named, if they are.
- **CHANGELOG `## 0.32.0 (2026-12-20)`** in the 0.31.0 style: intro; Changed (deploy keeps a custom URL and headers and stops on
  `key_where`; key routes refuse unknown properties; the owner-key message); Added (where rules, `keys update`/`PATCH`,
  `invite_user` `where`, profile headers, `key.update`/`key.refuse`, `--new-owner-key`, migration `0014_v16.sql`);
  Decisions (IP and host only, why not `CF-Worker` or `Femtocms-Key`; never wider; children follow live; refusals logged at
  most hourly; owner keys may be fenced; no device flow).
- **Action needed** (the same texts, in order, in CHANGELOG and in `cli/assets/upgrade-notes.json` as 0.32.0 notes with
  `render: false`, `php: false`):
  1. `Run femtocms upgrade (database version 16), and upgrade the CLI and the Worker together: an older Worker ignores where and makes keys without the rule (a 0.32.0 CLI revokes such a key at once and stops).`
  2. `POST /api/users/<user>/keys now refuses properties it does not take (422 validation_failed naming each one). Check scripts that create keys over the HTTP API.`
  3. `Changes to a key's rule (key.update) and uses of a key from a place its rule does not allow (key.refuse, at most one row an hour per key) are now in the activity log: scripts that count log rows by action will see them.`
  4. `femtocms deploy now keeps a profile's custom URL and headers, and stops instead of registering another owner key when the saved key cannot be used from here (key_where); pass --new-owner-key to register one.`
  Then the line `` Run `femtocms upgrade`: the database version goes from 15 to 16. ``

## 10. Real-Cloudflare checks (before release; the owner runs them)

| # | Check | Expect |
|---|---|---|
| 1 | `CF-Connecting-IP` seen by the Worker on workers.dev and on a custom domain, over IPv4 and IPv6, from curl | the client's IP |
| 2 | the same with the client sending `CF-Connecting-IP: 1.2.3.4` | overwritten by Cloudflare (if not, the ip kind must be withdrawn) |
| 3 | a Worker on another account calling the site with `fetch` | `2a06:98c0:3600::103` |
| 4 | `request.url` host on a custom domain, a route, workers.dev and a preview URL; Host spoofing (`curl --resolve admin.example.com:443:<workers.dev IP>`, `-H "Host: admin.example.com"` to workers.dev) | no way to reach the Worker as `admin.example.com` without passing that hostname's Access |
| 5 | Access with a service token in front: the origin sees `Authorization: Bearer fcms_...` unchanged | forwarded |
| 6 | `femtocms login --header` with a service token, then `keys list`, `export` (a private and a public file) through Access | works; nothing reaches the origin without the token |
| 7 | `claude mcp add --header` through Access | the MCP tools work |
| 8 | `femtocms dev`: `CF-Connecting-IP` is `127.0.0.1` without a client header, and the client's value when one is sent | as read in miniflare |
| 9 | `deploy` on a site whose owner key has `--host admin.example.com`, from a profile logged in on that host with headers | the key check passes; without the profile, deploy stops on `key_where` |
