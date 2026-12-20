# femtocms 0.29.0 Field Removal Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Removing a field deletes its values (undoable through a revision written per entry), saves store only defined fields, a migration clears values left by earlier removals, and a rule or type change warns with a count of stored values that no longer fit.

**Architecture:** All removal work is SQL statements inside the `updateCollection` D1 batch (snapshot INSERT, then `json_remove` UPDATEs), so the definition and the data change together. `persistable` is deleted. Rule-change counting is a new module `worker/src/core/rule-check.ts` run after the save, reusing `validateData`. Migration `0012_v14.sql` restores the invariant for old data.

**Tech Stack:** TypeScript, Cloudflare Workers + D1 (SQLite JSON1), vitest with `@cloudflare/vitest-pool-workers` (project `worker/vitest.config.ts`) and a node project for `cli/test`.

**Spec:** `docs/superpowers/specs/2026-12-20-femtocms-0-29-0-field-removal-design.md` (read the section a task names; its texts are exact copy).

## Global Constraints

- Work only in `/Users/tomotakayajima/Desktop/yjm/git/femtocms/.worktrees/fld0290` (branch `fld0290`). Never merge, push, tag, publish, or touch a Cloudflare account. Never use bare `git stash`. Never print keys.
- Every commit message ends with a blank line then `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Never silently ignore a mistaken input; refinement over compatibility (pre-1.0): delete dead code and dead tests, no compatibility shims.
- Field names reach SQL only through `safeName` (collections.ts) — never interpolate an unchecked name.
- User-facing texts (errors, hints, warnings, MCP/CLI descriptions) are copied verbatim from the spec sections 2.1, 2.2, 2.4, 2.5.
- Migration is `worker/migrations/0012_v14.sql`; `SCHEMA_VERSION = 14` (worker/src/core/schema.ts).
- Rule-check cap: `PlanLimits.ruleCheck` = Free 2,000, Paid 20,000 values.
- Version 0.29.0 in package.json, package-lock.json (root `version` and `packages[""].version`) and cli/test/deploy.test.ts.
- Single test file: `npx vitest run <path>`; the full gate (final task only, output redirected to a file): `npm run build:worker && npm run typecheck && npm test && npm run build`. Known noise: ~26 "Network connection lost" lines and 2 `.text()` warnings.

## Review Focus

- An update that renames a list and removes one of its sub-fields at once: the removal must run under the old list name before the rename moves, and the snapshot revision must end up under the new name (Task 2 test "list renamed and sub-field removed in one update").
- A list holding a non-object item (string, number, null) when a sub-field is removed: item kept in place, order kept, no `malformed JSON` (Task 2 regression test).
- Values of JSON types other than strings (booleans, nested objects, arrays, numbers) going through the snapshot, the list rebuild and the migration: types unchanged (Task 2 and Task 3 tests assert a boolean and a nested object).
- Restoring an old revision after the field was re-added with an incompatible type: `validation_failed` as before, not a silent drop (Task 1 test).
- A rule check on a collection whose changed field is held by no entry, or only by stored `null`: no warning and no examples (Task 4 test).

---

### Task 1: Saves store only defined fields; restore warns about fields that no longer exist

**Files:**
- Modify: `worker/src/core/write-plan.ts:146-151` (delete `persistable`), callers at :252, :304, :325 (use the validated data directly); the doc comment at :160 that names `persistable`
- Modify: `worker/src/core/entries.ts:24` (import), `:505-551` (`restoreRevision`), `:390` (`saveRow` opts)
- Modify: `worker/src/core/transfer.ts:82-83` (comment: drop "stale keys kept by R1 go")
- Modify: `worker/src/mcp/server.ts` `restore_revision` description (spec 2.5 last bullet)
- Test: `worker/test/entries.test.ts` (replace the test at :168), `worker/test/revisions.test.ts`

**Interfaces:**
- Produces: `saveRow(ctx, c, w, opts?: { action?; detail?; warnings?: string[] })` — `opts.warnings` are put before the draft-reference warnings in the record's `WriteInfo.warnings`.
- Produces: `goneFields(fields: FieldDef[], data: Record<string, unknown>): string[]` in `worker/src/core/write-plan.ts` — top-level keys not defined, then for each defined `list` whose stored value is an array, sub-keys of object items not defined, labelled `list.sub`; distinct, in data key order.

- [ ] **Step 1: Write the failing tests**

In `entries.test.ts` replace "stored values of fields removed from the schema remain and do not break on update" with "a save stores only defined fields": put `old: "x"` into an entry's data with SQL, `updateEntry` another field, then `SELECT data` has no `old` key. Same for publish and for a `put` on a single collection.

In `revisions.test.ts` add:
- "restoring a revision leaves out fields the collection no longer has, and warns": collection `posts` with `title`, `body`, list `items` with sub-fields `sku`, `qty`; entry edited once (so a revision exists); remove `body` and `items.sku` from the definition by SQL (`UPDATE collections SET fields = ?`, then the test's ctx is fresh); restore the revision → stored data has no `body` and items without `sku`; `writeInfo(record)!.warnings[0]` equals `This revision holds values for fields the collection no longer has: body, items.sku. They were not restored. To bring them back, add the field again (collections update), then restore this revision again.`
- "restoring a revision whose field came back with another type is refused": `body` re-added as `number` → `validation_failed`.
- Unit test of `goneFields` with a boolean value, a non-object list item, and a list stored as a string (not an array: no sub-keys reported, the list key itself is defined so not reported).

- [ ] **Step 2: Run them to verify they fail**

Run: `npx vitest run worker/test/entries.test.ts worker/test/revisions.test.ts`
Expected: FAIL (stale key still stored; no warning; `goneFields` not exported).

- [ ] **Step 3: Implement**

Delete `persistable` and its import; each caller saves the validated data (`merged.data` / `v.data`). In `restoreRevision` compute `goneFields(c.fields, stored)`; when non-empty pass the warning (exact copy, names joined by `, `) through `saveRow(..., { action, detail, warnings })`. Update the MCP `restore_revision` description with "Values of fields the collection no longer has are not restored (the result warns)." and the mcp description snapshot if one fails.

- [ ] **Step 4: Run the tests and the neighbours**

Run: `npx vitest run worker/test/entries.test.ts worker/test/revisions.test.ts worker/test/transfer.test.ts worker/test/mcp.test.ts worker/test/present.test.ts`
Expected: PASS. If transfer.test.ts:223 sets up its stale key through a write path that no longer keeps it, set it with SQL instead and keep its export assertion; delete only its line `// R1: still stored` expectation.

- [ ] **Step 5: Commit**

```bash
git add -A worker/src worker/test
git commit -m "feat: saves store only defined fields; restoring a revision warns about fields that no longer exist"
```

---

### Task 2: Removing a field deletes its values in the definition's batch

**Files:**
- Modify: `worker/src/core/collections.ts` — `holdsValueIn` (:297), new removal statement builders next to `renameStatements` (:365), `renameTooLarge` (:378) generalised, `UpdatedCollection` (:385), `updateCollection` (:409-543): conflict hint, batch order, catch block, answer, log detail
- Create: `worker/test/field-removal.test.ts`
- Modify: `worker/test/collections.test.ts` — rewrite "allowRemove confirms; the values stay stored" (:738) and "a field without values is removed …" (:751) to the new behaviour (or move them into the new file)
- Modify: `worker/test/ledger-definition.test.ts` (balance-field removal test)

**Interfaces:**
- Consumes: Task 1 (saves no longer re-add stale keys; restore warning).
- Produces: `UpdatedCollection.removed?: { field: string; entries: number }[]` (only removals with `entries > 0`, labels as allowRemove names them, plan order); activity `detail.removed` same array.
- Produces: `removalStatements(ctx: Ctx, collectionId: string, removals: Removal[], held: Removal[]): D1PreparedStatement[]` in collections.ts — `[snapshot INSERT (only when held is non-empty), top-level json_remove UPDATE (when any top-level removal), one rebuild UPDATE per list.sub removal]`.
- Produces: `updateTooLarge(what: { renames: boolean; removals: boolean }): FemtoError` replacing `renameTooLarge`.

- [ ] **Step 1: Write the failing tests** (`worker/test/field-removal.test.ts`, helpers as in collections.test.ts:703-717)

1. "allowRemove deletes the values in live and trashed entries": entries A (live, body "x"), B (trashed, body "y"), C (no body); update with `allowRemove: ["body"]` → `removed` toStrictEqual `[{ field: "body", entries: 2 }]`; stored data of A and B toStrictEqual `{ title: … }`; `updated_at` and `updated_by` of A unchanged.
2. "each entry holding a value gets one revision with the old content": A and B each have exactly one new row in `entry_revisions` whose `data` has `body`, `replaced_by` = the caller's user id (null for the admin ctx), `authored_by` = the entry's `updated_by`, id matching `/^r_[0-9a-z]{12}$/`; C gets none; an entry holding only `"body": null` (set by SQL) gets none and its `body` key is gone.
3. "undo: add the field back and restore the snapshot revision": the value is back in `getEntryRecord`.
4. "a list sub-field: removed from every item, other keys and item order kept, non-object items kept": items `[{sku:"a",qty:1,ok:true},"raw",{qty:2,meta:{x:1}},{sku:"b"}]` → `[{qty:1,ok:true},"raw",{qty:2,meta:{x:1}},{}]`; `removed` `[{ field: "items.sku", entries: 1 }]`; one snapshot.
5. "regression: removing a sub-field of a list that holds a string item works" (was a 500 `malformed JSON`): list `["raw"]` only, removal of `items.sku` with no allowRemove succeeds.
6. "several removals and a rename in one update: one snapshot per entry, renamed in the snapshot too": remove `body` and `items.sku`, rename `title` -> `headline`; each entry with a removed value has exactly one new revision, whose data holds `headline` (not `title`), `body` and the old items.
7. "list renamed and sub-field removed in one update": `items` -> `lines` with `sku` dropped → stored `lines` items lack `sku`; snapshot holds `lines` with `sku`.
8. "removing a unique field drops its index; another collection's same-name index stays": two collections with `sku` unique; remove from one → `entries_unique_sku` still exists and the other's uniqueness still refuses a duplicate; remove from both → index gone (sqlite_master).
9. "a batch D1 refuses changes nothing": wrap `ctx.db` (as collections.test.ts does for the rename case, search `renameTooLarge`/`payload_too_large` there) so `batch` throws a plain Error → `payload_too_large`, message `The update did not finish in one database batch, so nothing was changed`, hint contains `Remove step by step instead`; definition and data unchanged.
10. "the activity row carries detail.removed".
11. "rename onto a removed name: no conflict, and revisions lose that name": remove `body` (allowRemove), then rename `note` -> `body` → succeeds; the snapshot revision no longer has `body`.
12. "conflict hint says the values are deleted": message unchanged, hint toBe the spec 2.5 text for one field (`allowRemove: ["body"] (CLI: --allow-remove body)`).

`ledger-definition.test.ts`: "removing the balance field with allowRemove deletes the amounts and ends the ledger": lines lose the amount key, `ledgerOf(fields)` null, the `entries_balance_…` index gone.

- [ ] **Step 2: Run them to verify they fail**

Run: `npx vitest run worker/test/field-removal.test.ts worker/test/ledger-definition.test.ts`
Expected: FAIL (values still stored, no `removed`, test 5 throws `malformed JSON`).

- [ ] **Step 3: Implement**

`holdsValueIn` and the list rebuild guard non-object items with `CASE WHEN j.type = 'object' THEN j.value END`. Snapshot and UPDATE SQL as spec 2.1 (holds-a-value predicate for the snapshot; holds-a-key, null included, for the UPDATEs; nest `json_remove` past 31 paths). Batch: `[guard?], save, ...removalStatements, ...moves, ...assertion, ...logged`. Catch: `if ((renames.length === 0 && removals.length === 0) || err instanceof FemtoError) throw err;` then `updateTooLarge({ renames: renames.length > 0, removals: removals.length > 0 })` with spec 2.1's message and hint (the rename sentence is today's `renameTooLarge` hint sentence starting "Rename step by step instead"). Conflict hint per spec 2.5. If aggregate `ORDER BY` inside `json_group_array` fails under workerd, use `(SELECT json_group_array(x) FROM (SELECT … ORDER BY j.key))` and say so in the report.

- [ ] **Step 4: Run the tests and neighbours**

Run: `npx vitest run worker/test/field-removal.test.ts worker/test/collections.test.ts worker/test/ledger-definition.test.ts worker/test/indexes.test.ts worker/test/activity.test.ts`
Expected: PASS (the `overwritten` tests at collections.test.ts:526/554 still pass: Task 3 removes them).

- [ ] **Step 5: Commit**

```bash
git add -A worker/src worker/test
git commit -m "feat: removing a field deletes its values, keeping each entry's content as a revision"
```

---

### Task 3: Migration 0012_v14 clears values left by earlier removals; the leftover-value rules go

**Files:**
- Create: `worker/migrations/0012_v14.sql`
- Modify: `worker/src/core/schema.ts:4` (`SCHEMA_VERSION = 14`)
- Modify: `worker/src/core/collections.ts` — delete the `overwritten` conflict, the `holdsValue(r.to)` counts and their index arithmetic in `updateCollection`, and the leftover sentence in `renameStatements`' doc comment
- Modify tests: `worker/test/migrations.test.ts` (names list, every `"13"` → `"14"`, the filter lists gain `"0012_v14.sql"`), `cli/test/schema-check.test.ts`, `cli/test/local-runner.test.ts`, `cli/test/deploy.test.ts` (schema `"13"` → `"14"`, migration lists gain `0012_v14.sql`, "Applied migration" line), `worker/test/collections.test.ts` (delete "a rename onto a name with leftover values is refused unless allowRemove names it"; keep :554 only if it still tests something true, else delete)

**Interfaces:**
- Consumes: Task 2's `updateCollection` (count list now: per rename `holds(r.from)`, then per removal).
- Produces: schema 14 invariant: every stored key is a defined field, top level and inside list items.

- [ ] **Step 1: Write the failing migration test** (`migrations.test.ts`, following the existing "from schema N" tests that apply a subset then the rest)

"0012 deletes values of fields no longer defined, keeping a revision per entry": apply migrations up to 0011; insert with SQL a collection `posts` fields `[title text, flag boolean, meta json, items list{sku,qty}]`, a trashed collection with one entry, and entries: E1 `{title:"a",flag:false,meta:{x:[1,{y:true}]},old:"x",items:[{sku:"s",qty:1,gone:2},"raw"]}` (live), E2 same shape trashed, E3 in the trashed collection with `old`, E4 `{title:"b",flag:true,items:[{sku:"t"}]}` (clean). Apply 0012. Assert: E1 data toStrictEqual `{title:"a",flag:false,meta:{x:[1,{y:true}]},items:[{sku:"s",qty:1},"raw"]}` (booleans stay booleans); E2, E3 cleaned; each of E1–E3 has exactly one new revision with the old data, `replaced_by` NULL, `authored_by` = its `updated_by`, id `/^r_[0-9a-f]{12}$/`; E4 data byte-identical and no revision; schema_version `"14"`.

- [ ] **Step 2: Run it to verify it fails**

Run: `npx vitest run worker/test/migrations.test.ts`
Expected: FAIL (no 0012_v14.sql).

- [ ] **Step 3: Implement**

The SQL per spec 2.3 (header comment like 0011's: "Schema 14 (femtocms 0.29.0): …"), INSERT revisions first, then UPDATE, both with the same stale-key predicate, last line `UPDATE settings SET value = '14' WHERE key = 'schema_version';`. Delete the `overwritten` conflict code.

- [ ] **Step 4: Run tests**

Run: `npx vitest run worker/test/migrations.test.ts worker/test/collections.test.ts worker/test/field-removal.test.ts cli/test/schema-check.test.ts cli/test/local-runner.test.ts cli/test/deploy.test.ts`
Expected: PASS (local-runner needs `npm run build:worker` first if it reads the built worker; run it).

- [ ] **Step 5: Commit**

```bash
git add -A worker cli/test
git commit -m "feat: schema 14 deletes values of fields removed before 0.29.0, keeping a revision per entry"
```

---

### Task 4: A rule or type change warns with a count of stored values that no longer fit

**Files:**
- Create: `worker/src/core/rule-check.ts`
- Modify: `worker/src/core/plan.ts` (`PlanLimits.ruleCheck`: free 2000, paid 20000; document it in the interface comment with the measured cost from Step 5)
- Modify: `worker/src/core/collections.ts` `updateCollection` — after `syncIndexes`, append the warnings
- Create: `worker/test/rule-check.test.ts`
- Modify: `worker/test/entries.test.ts:889` area only if its expectations change (it relies on a type change keeping values; it should still pass)

**Interfaces:**
- Consumes: Task 2/3 `updateCollection` (renames as `{ from: string; to: string }[]`).
- Produces (rule-check.ts):
  - `changedRuleFields(before: FieldDef[], after: FieldDef[], renames: { from: string; to: string }[]): FieldDef[]` — the new definitions to check (spec 2.4 "Checked fields").
  - `ruleWarnings(db: D1Database, collectionId: string, fields: FieldDef[], cap: number): Promise<string[]>` — one SELECT, per-value `validateData`, one warning per field with failures.
  - `newlyUniqueFields(before: FieldDef[], after: FieldDef[], renames: { from: string; to: string }[]): FieldDef[]`.
  - `uniqueWarnings(db: D1Database, collectionId: string, fields: FieldDef[]): Promise<string[]>`.

- [ ] **Step 1: Write the failing tests** (`rule-check.test.ts`, through `updateCollection` unless noted; exact texts from spec 2.4)

1. "a tightened pattern warns with the count, the messages and up to 5 examples": 7 entries (one trashed) with `sku` values failing a new `pattern` and `maxLength`; warning toBe the spec text with `7 entries`, messages `does not match the pattern; too long` (use validateData's actual messages — read them in validate.ts and write them literally), first example with its slug, 5 ids in `created_at, id` order.
2. One test each, asserting the count and message: `min`/`max`, `integer`, `options` (single), `options` with `multiple`, `multiple` turned off (an array no longer fits), type change `text` -> `number` (values kept: stored data unchanged), list sub-field `maxLength` tightened (label `"items"`).
3. "a loosened rule or a label change warns nothing and runs no rule query" (count statements with `countingDb` from `./fixtures/count-db`).
4. "stored null and absent values are not counted".
5. "the count includes the trash" (wording `(trash included)` and the trashed id among examples).
6. "1 entry is singular".
7. Unit: `ruleWarnings(env.DB, id, [def], 3)` over 5 failing entries → `"sku": at least 3 entries of the first 3 values checked (trash included) hold …`.
8. "unique turned on with duplicates warns": values A-1 ×2, B-2 ×3, C-3 ×1 → `"sku" is now unique, but 2 values are each held by more than one entry (5 entries, trash included), for example "A-1" (e_…, e_…). …`; no duplicates → no warning; a number field shows the bare number.
9. "a rename with a rule change checks under the new name".

- [ ] **Step 2: Run to verify failure**

Run: `npx vitest run worker/test/rule-check.test.ts`
Expected: FAIL (module missing).

- [ ] **Step 3: Implement** per spec 2.4; names through `safeName` (export it from collections.ts or move it to a shared place in rule-check.ts's import); cap from `limitsOf(ctx.env).ruleCheck`.

- [ ] **Step 4: Run tests**

Run: `npx vitest run worker/test/rule-check.test.ts worker/test/collections.test.ts worker/test/entries.test.ts worker/test/plan.test.ts`
Expected: PASS.

- [ ] **Step 5: Measure, do not commit the measurement**

In a throwaway test (deleted before commit), insert 10,000 entries with short `sku` strings, time `ruleWarnings` with a pattern change (`performance.now()` around it, 3 runs). Put the numbers in the report and one line in the `PlanLimits` comment ("a pattern check of 10,000 short values took ~N ms locally").

- [ ] **Step 6: Commit**

```bash
git add -A worker/src worker/test
git commit -m "feat: a rule or type change warns with how many stored values no longer fit; unique warns about duplicates"
```

---

### Task 5: MCP and CLI texts

**Files:**
- Modify: `worker/src/mcp/server.ts:371-395` (`update_collection` description and `allowRemove` describe)
- Modify: `cli/src/commands/content.ts:811` (`--allow-remove` help)
- Test: `worker/test/mcp.test.ts` (:355 test, description snapshot in `worker/test/__snapshots__` if present), `cli/test/commands.test.ts` (help text if asserted)

**Interfaces:**
- Consumes: Task 2 `removed`, Task 4 warnings.

- [ ] **Step 1: Write the failing tests**

mcp.test.ts: extend "update_collection removes a field that holds values only with allowRemove" to assert the result has `removed: [{ field, entries }]` and that the stored data no longer holds the field; add "update_collection warns about values that no longer fit" (pattern tightened → `warnings[0]` starts with `"<field>": 1 entry`). Assert the tool description contains `Their values are deleted from every entry` and not `come back`; `allowRemove`'s describe contains `are deleted (kept in each entry's revisions)` and not `rename's target`. commands.test.ts: the help of `collections update` contains `its values are deleted (each entry keeps them in a revision)`.

- [ ] **Step 2: Run to verify failure**

Run: `npx vitest run worker/test/mcp.test.ts cli/test/commands.test.ts`
Expected: FAIL on the texts.

- [ ] **Step 3: Implement** the texts verbatim from spec 2.5; update snapshots with `-u` only for the changed descriptions (inspect the snapshot diff).

- [ ] **Step 4: Run tests**

Run: `npx vitest run worker/test/mcp.test.ts cli/test/commands.test.ts cli/test/guide.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add -A worker cli
git commit -m "docs: MCP and CLI say a removed field's values are deleted and kept in revisions"
```

---

### Task 6: Reference, changelog, upgrade notes, version, full gate

**Files:**
- Modify: `docs/reference.md` (spec section 5: "Changing the schema" ~:153, "Renaming a field" ~:162 leftover sentence, "Removing a field" ~:167, `unique`, "Revisions" ~:308, Workers plan cost note next to rename's; grep `remove plus an add`, `stay stored`, `come back`, `leftover`)
- Modify: `CHANGELOG.md` (new `## 0.29.0` above `## 0.28.0`, same style as 0.28.0's entry)
- Modify: `cli/assets/upgrade-notes.json` (a note `{"version":"0.29.0","render":false,"php":false,"text":…}` with the Action needed)
- Modify: `package.json`, `package-lock.json`, `cli/test/deploy.test.ts` (0.28.0 → 0.29.0, as commit 7c4619f did)

**Interfaces:** consumes everything above; produces the release-ready branch.

- [ ] **Step 1:** Write the docs per spec section 5 (examples use the spec's exact warning texts; include the undo path of 2.2 and the step-by-step removal of 2.1).
- [ ] **Step 2:** Bump the version in the three files.
- [ ] **Step 3:** Check for stale texts: `grep -rn "stay stored\|come back when a field\|remove plus an add\|leftover value\|rename's target" docs/reference.md worker/src cli/src cli/assets README.md` → Expected: no hits.
- [ ] **Step 4: Full gate**

Run: `npm run build:worker > /tmp/gate.log 2>&1 && npm run typecheck >> /tmp/gate.log 2>&1 && npm test >> /tmp/gate.log 2>&1 && npm run build >> /tmp/gate.log 2>&1; echo $?` (use the scratchpad path the controller gives instead of /tmp)
Expected: `0`; the test summary shows no failed test (known noise only).

- [ ] **Step 5: Commit**

```bash
git add -A docs/reference.md CHANGELOG.md cli/assets/upgrade-notes.json package.json package-lock.json cli/test/deploy.test.ts
git commit -m "docs: 0.29.0 field removal and rule-change warnings in the reference, changelog and upgrade notes; version 0.29.0"
```
