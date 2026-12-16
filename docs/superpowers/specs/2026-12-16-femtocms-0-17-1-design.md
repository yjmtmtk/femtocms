# femtocms 0.17.1: first deploy survives a cold Worker, and the local owner key never reaches production

Short design (a small change). Source: a user report from moving a microCMS site to femtocms 0.16.0.

## Intent

Two clear bugs, nothing else from the report:

1. The first `femtocms deploy` created production, found it empty, then the content move failed with `HTTP 404`, and the CLI said production "may now hold part of the local content" and only offered `destroy` + `deploy`. Production was in fact empty; a manual `import` a few seconds later worked. A Worker deployed a moment ago can answer from an edge that does not run it yet (Cloudflare's own 404 page, or no connection) for a few seconds. Only the emptiness check waits for that today, not the move itself.
2. The manual recovery the user took (`femtocms --local export`, then `femtocms import`) made the local owner key a working admin key in production. That key is printed on every `femtocms dev` start and sits in `.femtocms/local.json`. `deploy`'s own move already removes it (`dropKey`); the manual path does not.

Non-goals (from the same report, deliberately left out): Markdown hard line breaks, a claude.ai guide, `entries create --html`, the one-off `users list` 500.

## Design

### 1. The move waits for a cold Worker, and a failure reports what production really holds

- Every request the move sends to the new production (media `PUT`s, upload sessions, `POST /api/import`) goes through the same "not up yet" wait as the emptiness check: a 404 whose body is not a femtocms JSON error (the Worker never ran), or a failure to connect, is retried every 2 s for up to 60 s in total for the whole move. A 404 that femtocms itself answered (JSON error body) is a real answer and is not retried. Retrying is safe: media `PUT`s with an import id overwrite the same staged file, and `/api/import` refuses a site that is not empty, so a repeated import that had in fact gone through cannot double anything.
- The emptiness check uses the same rule (today it retries every 404, including femtocms's own JSON 404s; it should retry only the cold-edge ones, so the two agree).
- When the move still fails, the CLI checks again whether production is empty (with the same wait):
  - empty → nothing was written: the message says so and tells the user to run `femtocms deploy` again (the existing `NOT_MOVED_RETRY` path; deploy moves the content again because no transfer mark was written);
  - not empty → the import may have gone through and only its answer was lost, or it is partial: say that production already holds content, to check it with `femtocms entries list <collection>`, and to `destroy` + `deploy` only if it is incomplete;
  - the re-check itself fails → today's cautious message (may hold part).

### 2. `export` from the local site leaves out the local owner key

- `femtocms export` run against the local site (the connection resolved from `.femtocms/local.json`, i.e. `--local` or a folder not yet deployed) removes the key whose hash is the local owner key's from `data.json`, and says so on stderr: `Left out the local owner key: it is printed by femtocms dev and must not work in production.` Every other user and key is kept.
- `deploy`'s move keeps calling `dropKey` (it exports through `exportCmd` directly); both use one helper.
- Production exports are unchanged (they must carry keys, for moving a site between accounts).

## Approaches considered

- For 1: (a) retry only the first media `PUT` — misses the import request and multi-request moves; (b) **retry cold-edge answers on every move request, then re-check emptiness on failure** — chosen; (c) a `deploy --retry-transfer` command — unnecessary once (b) tells the truth: plain `deploy` already retries an empty production.
- For 2: (a) **drop the key at local export** — chosen: closes every manual path at the source; (b) drop at import by reading the cwd's `local.json` — only works when import runs in that folder; (c) warn after import — leaves the key working.

## Tests (TDD)

- deploy: a fake production that answers a non-JSON 404 for the first media `PUT` (and once for `/api/import`) then succeeds → the move completes, the content arrives, `transferred: true`.
- deploy: a femtocms JSON 404 during the move is not retried and fails at once.
- deploy: the move fails for good while production stays empty → the message says nothing was moved and to run `femtocms deploy` again; no "may now hold part" text; a second `runDeploy` moves the content.
- deploy: the move fails and production is not empty → the "already holds content, check it" message.
- deploy: the emptiness check no longer retries a femtocms JSON 404.
- export: `--local` export omits the local owner key's hash, keeps other keys, prints the notice; a production export keeps all keys.

## Release

0.17.1, patch. CHANGELOG "Fixed" for both, plus a note for anyone who already did the manual move: run `femtocms keys list` in production and revoke the owner key that is not production's own (`keys revoke <id>`).

Acceptance on real Cloudflare: a throwaway site with local content (a collection, entries, a media file), first `deploy` → content moved (the real cold-edge window may or may not show up; the fake-fetch tests pin the retry). Then `--local export` → `data.json` has no local owner key. Destroy the site.
