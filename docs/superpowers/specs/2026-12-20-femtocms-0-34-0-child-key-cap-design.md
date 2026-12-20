# femtocms 0.34.0 design: a child key reaches at most a manager, on every channel

Against main 745834c (0.33.0). No database change. Owner-approved decision; this spec records how it lands.

## Intent

femtocms's rule is that what a caller may do is decided by its role and its key, never by the channel: the CLI, the HTTP
API and MCP share one rule set. Until 0.33.0 one rule broke that: `ctx.viaMcp` capped an admin at a manager's reach for
people and the activity log, but only over MCP. The cap protected against an AI session (often prompt-injectable) minting
an admin or rewriting the owner. The thing that marks such a session is not the channel but the key: a session connected
through an MCP sign-in page holds a child key (an app key), and a script given `keys create --child` holds one too. So the
cap moves from the channel to the key.

## The one rule

**A child key reaches at most what a manager reaches, and manages no keys but invitations.**

- A child key is any key whose id differs from its root (`ctx.key.id !== ctx.key.rootId`): an app key (MCP sign-in page,
  OAuth) or an own child key (`keys create --child`, `POST /api/keys`).
- A root key acts per its role on every channel. An admin's root key sent as a header to `/mcp` is a full admin for people
  and the activity log.
- `viaMcp` is removed. Nothing in the rules reads the channel.

## What changes per surface

| Surface | Root key | Child key (any role) |
|---|---|---|
| People: add, change, remove, invite (HTTP `/api/users…`, MCP `invite_user`, `update_user`, `remove_user`) | per role | a manager's reach: only managers, editors and contributors, and only those roles given (an admin's child key is capped; a manager's is unchanged) |
| Activity log (HTTP `GET /api/activity`, MCP `list_activity`) | per role | an admin's child key reads as a manager (admins', readers' and submitters' keys and connections hidden) |
| Other people's keys: `GET /api/keys` (a manager's or admin's list), `DELETE /api/keys/:id` (anyone's), `PATCH /api/keys/:id`, `POST /api/users/:user/keys` without `invitation` | per role | `403` `A child key cannot manage keys` (the same text as own keys in 0.33.0) |
| Invitations: `POST /api/users/:user/keys` with `invitation: true`, MCP `invite_user` | per role | allowed within a manager's reach (inviting a person is a people action; `invite_user` from an MCP sign-in session keeps working), never for its own user (`403` `A child key cannot manage keys`) |
| Own keys: rotate, list, revoke, child keys | as 0.33.0 | as 0.33.0: refused |
| Webhook `GET/PUT/DELETE /api/webhook` | admin | `403` `A child key cannot use the rebuild webhook` (a manager gets `requires the admin role` as before) |
| Export, import `GET /api/export`, `POST /api/import`, import file uploads (`PUT /api/media/:id`, `importId` sessions) | admin | `403` `A child key cannot export or import` (before any cleanup, so a refused import deletes no file) |
| Collections, reset | admin | unchanged (not part of the cap) |
| `/mcp` for readers and submitters | `403` | `403` (MCP has no tools for them) |

Texts (all `403 forbidden`; one hint names the way out):

- people, out of reach: `A child key reaches only managers, editors and contributors`; giving another role: `A child key gives
  only the roles manager, editor and contributor`. Hint for both: `Use your own key, not an app's: an admin's own key reaches
  admins, readers and submitters too (femtocms users and femtocms keys in a terminal, the HTTP API, or MCP with the key in a
  header). An app connected through an MCP sign-in page holds a child key.`
- keys: `A child key cannot manage keys`, hint `Use your own key, not an app's: manage keys from a terminal (femtocms keys) or
  with your own key over the HTTP API; a child key may still invite people. An app connected through an MCP sign-in page holds a child key.`
  The 0.33.0 own-key refusal gets this hint too (one text for one rule).
- webhook: hint `Use your own admin key, not an app's: femtocms webhook in a terminal, or your own key over the HTTP API. A
  child key reaches at most what a manager reaches.`
- export and import: hint `An export holds every user and key hash and an import makes users and keys: use your own admin
  key, not an app's (femtocms export and femtocms import in a terminal).`

Order: a role check first (`requireManager`, `requireAdmin`), then the child check, so a manager's child key on the webhook
hears what a manager hears.

## MCP

- No new tools. Other people's keys and the webhook stay off MCP: a missing tool, not a different permission.
- Tool descriptions are the same for a root and a child key of one role (the tools/list cache key stays
  `[role, scoped, caps]`). The people tools and `list_activity` say in their text that a child key reaches only managers,
  editors and contributors (reads as a manager), and an admin's own key everyone.
- Instructions (not cached) may differ by key: an admin session on a child key gets one line saying it reaches at most what
  a manager reaches; every admin gets one line saying there are no MCP tools for other people's keys or the webhook.
  Every "over MCP an admin…" wording goes.

## Decisions

1. **Child keys never manage other people's keys, a manager's child key included.** 0.33.0 already refused child keys every
   own-key operation; keeping a manager's or admin's child key able to list, revoke, re-rule and make keys for others left
   two rules. Cost if wrong: a script on a manager's child key that revokes or lists others' keys over HTTP breaks and must
   use the root key (named in Action needed).
2. **Invitations stay open to a child key** (within a manager's reach), on every channel, `replace: true` included: inviting
   is a people action, and `invite_user` over an MCP sign-in session is the main way an AI onboards someone. Cost if wrong: an
   app key can still hand out a manager's invitation, as it could in 0.33.0 over MCP, and an app that redeems one itself
   holds a root key of at most a manager's reach. The bound that holds is the reach (never an admin's), not "no keys at all".
   Added after review: a child key never invites its own user, since that invitation would become a root key of the same
   person in the app's hands, and `replace` would revoke the person's own keys (a manager's app key could lock its person out).
3. **Export and import are refused to a child key.** An export lists every user and key hash; an import makes users and
   keys from a file. Leaving them open would let an admin's child key make an admin with a key it chose, breaking the rule.
   Cost if wrong: an export script on an admin's child key must use the root key.
4. **Collections and reset are left as they are** (no cap today: an admin's app key over MCP has the collection tools). They are the shape of the site, not people or keys.
5. **An admin's root key over MCP is a full admin.** Owner decision: a header key is the owner's own choice; an AI given it
   can invite an admin. The protection for chat sessions is that a sign-in page always makes a child key.
