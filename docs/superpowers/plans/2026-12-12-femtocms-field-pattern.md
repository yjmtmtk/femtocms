# Field `pattern` Option Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Text fields (`text`, `textarea`, `markdown`) get an optional `pattern` regex that every entry write must fully match, checked on the server.

**Architecture:** The rule lives in the one shared value validator (`worker/src/core/validate.ts`), so MCP, HTTP, CLI and import all get it. The collection-definition parser (`worker/src/core/collection-def.ts`) rejects a bad pattern when the collection is saved. Then the MCP tool text and the docs tell the AI: soft rules in `description`, hard rules in `pattern`.

**Tech Stack:** TypeScript, zod, vitest (workers pool), Cloudflare Workers.

**Spec:** docs/superpowers/specs/2026-12-12-femtocms-field-pattern-design.md

## Global Constraints

- `pattern` is allowed only on `text`, `textarea`, `markdown`. On other types: `validation_failed`, issue path `fields[i].pattern` (nested: `fields[i].fields[j].pattern`).
- Compiled as `new RegExp("^(?:" + pattern + ")$", "u")`. No flags option.
- Max pattern length: 200 characters. Longer → `validation_failed` at `fields[i].pattern`.
- Invalid regex → `validation_failed` at `fields[i].pattern`.
- Check order in the value checker: type, then `maxLength`, then `pattern`.
- `""` is never checked against the pattern.
- Value failure: message `does not match the pattern`; `expected` = `string matching /<pattern>/`, or `string (max N chars) matching /<pattern>/` when `maxLength` is set; `received` = the value, or its first 100 characters + `…` when longer than 100.
- Existing entries are not re-checked when a pattern is added or changed.
- Code, comments, docs in English. Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Gate: `npm run build:worker && npm run typecheck && npm test` all pass.

## Review Focus

1. Alternation without anchors: pattern `a|b` must reject `xb` and `ax` (the `(?:…)` group is what makes it full-match). → Task 1 test.
2. A default that violates the pattern is rejected on create; an invalid pattern with a default reports the pattern issue and does not throw. → Task 1 test.
3. A pattern on a text field inside a `list` is both checked at definition time and enforced on the nested value. → Task 1 test.
4. A long markdown body failing the pattern does not get echoed back whole in `received`. → Task 1 test.
5. Owners who write their own `^…$` anchors still get the expected behaviour. → Task 1 test.

---

### Task 1: `pattern` in the definition parser and the value checker

**Files:**
- Modify: `worker/src/core/types.ts:12` (FieldDef)
- Modify: `worker/src/core/validate.ts:55-61` (text checker), `:184-186` (`expectedOf` via `stringExpected`)
- Modify: `worker/src/core/collection-def.ts:15-30` (fieldSchema), `:64-93` (`checkFields`)
- Test: `worker/test/validate.test.ts`, `worker/test/collections.test.ts`, `worker/test/entries.test.ts`

**Interfaces:**
- Produces (validate.ts, exported):
  - `PATTERN_MAX_LENGTH = 200`
  - `PATTERN_TYPES: readonly FieldType[] = ["text", "textarea", "markdown"]`
  - `patternRegExp(pattern: string): RegExp` — returns `new RegExp("^(?:" + pattern + ")$", "u")`; throws `SyntaxError` on an invalid pattern. No cache (the spec allows per-call compilation).
- `FieldDef` gains `pattern?: string`.

- [ ] **Step 1: Write failing tests in `worker/test/validate.test.ts`** (new `describe("pattern")` block; fields built inline):

```ts
describe("pattern", () => {
  const code: FieldDef = { name: "code", type: "text", pattern: "[a-z0-9-]+" };
  const issues = (f: FieldDef, v: unknown) => validateData([f], { [f.name]: v }, { enforceRequired: true }).issues;

  it("a matching value passes and a non-matching one is reported", () => {
    expect(issues(code, "spring-sale")).toEqual([]);
    expect(issues(code, "Spring Sale")).toEqual([{
      path: "data.code", message: "does not match the pattern",
      expected: "string matching /[a-z0-9-]+/", received: "Spring Sale",
    }]);
  });
  it("matches the whole value, also with alternation", () => {
    const ab: FieldDef = { name: "x", type: "text", pattern: "a|b" };
    expect(issues(ab, "a")).toEqual([]);
    expect(issues(ab, "xb")).toHaveLength(1);
    expect(issues(ab, "ax")).toHaveLength(1);
  });
  it("owner-written anchors still work", () => {
    const f: FieldDef = { name: "x", type: "text", pattern: "^[0-9]{3}$" };
    expect(issues(f, "123")).toEqual([]);
    expect(issues(f, "1234")).toHaveLength(1);
  });
  it("an empty string is not checked", () => {
    expect(issues(code, "")).toEqual([]);
  });
  it("maxLength is checked first; the pattern is not reported on a too-long value", () => {
    const f: FieldDef = { name: "x", type: "text", maxLength: 3, pattern: "[a-z]+" };
    expect(issues(f, "ABCDE")).toEqual([expect.objectContaining({ message: "too long" })]);
    expect(issues(f, "AB")).toEqual([expect.objectContaining({
      message: "does not match the pattern", expected: "string (max 3 chars) matching /[a-z]+/",
    })]);
  });
  it("textarea and markdown are checked; received is cut to 100 chars", () => {
    const md: FieldDef = { name: "body", type: "markdown", pattern: "[a-z ]*" };
    const long = "X".repeat(150);
    expect(issues(md, long)).toEqual([expect.objectContaining({ received: "X".repeat(100) + "…" })]);
    expect(issues({ name: "t", type: "textarea", pattern: "[a-z]+" }, "ok")).toEqual([]);
  });
  it("a text field inside a list is checked", () => {
    const l: FieldDef = { name: "rows", type: "list", fields: [{ name: "sku", type: "text", pattern: "[A-Z]{3}" }] };
    expect(issues(l, [{ sku: "ABC" }, { sku: "abc" }]).map((i) => i.path)).toEqual(["data.rows[1].sku"]);
  });
});
```

- [ ] **Step 2: Write failing tests in `worker/test/collections.test.ts`** inside `describe("additional validation")`, using the existing `bad` / `issuesOf` helpers:

```ts
it("pattern on a non-text type is rejected", () => bad([{ name: "n", type: "number", pattern: "[0-9]+" }], "fields[0].pattern"));
it("an invalid pattern is rejected", () => bad([{ name: "c", type: "text", pattern: "[" }], "fields[0].pattern"));
it("a pattern over 200 characters is rejected; 200 is accepted", async () => {
  await bad([{ name: "c", type: "text", pattern: "a".repeat(201) }], "fields[0].pattern");
  await expect(createCollection(admin(), { name: "p200", fields: [{ name: "c", type: "text", pattern: "a".repeat(200) }] })).resolves.toBeTruthy();
});
it("a nested pattern is checked with its nested path", () =>
  bad([{ name: "l", type: "list", fields: [{ name: "s", type: "text", pattern: "(" }] }], "fields[0].fields[0].pattern"));
it("a default must match the pattern; an invalid pattern with a default reports only the pattern", async () => {
  expect(await issuesOf([{ name: "c", type: "text", pattern: "[a-z]+", default: "ABC" }])).toEqual(["fields[0].default"]);
  expect(await issuesOf([{ name: "c", type: "text", pattern: "[", default: "x" }])).toEqual(["fields[0].pattern"]);
});
```

- [ ] **Step 3: Write a failing write-path test in `worker/test/entries.test.ts`** (follow the file's existing create-collection / create-entry helpers): a collection with `{ name: "code", type: "text", pattern: "[a-z]+" }`; creating an entry with `data: { code: "ABC" }` rejects with `code: "validation_failed"` and an issue at `data.code`; with `"abc"` it succeeds. Also: after `updateCollection` adds `pattern: "[0-9]+"` to that field, the existing entry is still readable unchanged, and updating that entry with `code: "abc"` now rejects (existing entries are not re-checked; their next write is).

- [ ] **Step 4: Run the tests to see them fail**

Run: `npx vitest run worker/test/validate.test.ts worker/test/collections.test.ts worker/test/entries.test.ts`
Expected: the new tests FAIL (zod strictObject rejects the unknown `pattern` key / no pattern check).

- [ ] **Step 5: Implement**
  - `types.ts`: `pattern?: string` on `FieldDef`, next to `maxLength`.
  - `validate.ts`: add the three exports above. In the `text` checker, after the `maxLength` check: if `f.pattern !== undefined && v !== ""` and the value does not match `patternRegExp(f.pattern)`, `fail(...)` with the message / expected / received from Global Constraints. Extend `stringExpected(f)` so the `matching /<pattern>/` suffix also appears in `expectedOf` (used by the "required" issue).
  - `collection-def.ts`: `pattern: z.string().optional()` in `fieldSchema`. In `checkFields`, when `f.pattern !== undefined`, push one issue at `at("pattern")` for the first failing rule, in this order:
    - type not in `PATTERN_TYPES` → message `pattern applies only to text, textarea and markdown fields`
    - length > `PATTERN_MAX_LENGTH` → message `pattern is longer than 200 characters`, expected `a regular expression of at most 200 characters`
    - `patternRegExp` throws → message `pattern is not a valid regular expression: <error.message>`, expected `a JavaScript regular expression (u flag; anchors are added)`
  - If any pattern issue was pushed for this field, skip `checkDefault` for it (otherwise the checker would compile an invalid pattern).

- [ ] **Step 6: Run the tests to see them pass, then the gate**

Run: `npx vitest run worker/test/validate.test.ts worker/test/collections.test.ts worker/test/entries.test.ts` → PASS
Run: `npm run build:worker && npm run typecheck && npm test` → all pass

- [ ] **Step 7: Commit**

```bash
git add worker/src/core/types.ts worker/src/core/validate.ts worker/src/core/collection-def.ts worker/test/validate.test.ts worker/test/collections.test.ts worker/test/entries.test.ts
git commit -m "feat: pattern field option for text, textarea and markdown"
```

---

### Task 2: Tell the AI and the reader (MCP text, reference, changelog)

**Files:**
- Modify: `worker/src/mcp/server.ts:183-187` (create_collection description)
- Modify: `docs/reference.md:53-85` (Fields section)
- Modify: `CHANGELOG.md` (new top section)
- Test: `worker/test/mcp.test.ts`

**Interfaces:**
- Consumes: Task 1's `pattern` field option (behaviour as in Global Constraints).

- [ ] **Step 1: Write the failing test** in `worker/test/mcp.test.ts`, next to the existing description assertions (~line 113):

```ts
expect(tool("create_collection").description).toContain("maxLength?, pattern?,");
expect(tool("create_collection").description).toContain("hard rules");
```

- [ ] **Step 2: Run it to see it fail**

Run: `npx vitest run worker/test/mcp.test.ts` → FAIL

- [ ] **Step 3: Update the MCP description.** Add `pattern?` after `maxLength?` in the field list, and append this sentence after the existing "Write a clear `description`…" sentence:

  `Put soft rules (tone, length in sentences, what to avoid) in that description; put hard rules every write must pass in \`pattern\`, a regular expression the whole value must match (text, textarea, markdown only; e.g. "[a-z0-9-]+").`

- [ ] **Step 4: Run it to see it pass**

Run: `npx vitest run worker/test/mcp.test.ts` → PASS

- [ ] **Step 5: Update `docs/reference.md`**
  - Types table: the Options cell for `text`, `textarea`, `markdown` becomes `` `maxLength`, `pattern` ``.
  - After the table, a paragraph covering: `pattern` is a regular expression the whole value must match, checked on every write (MCP, HTTP, CLI, import); example `[a-z0-9-]+` accepts `spring-sale`, not `Spring Sale`; anchors are added and the `u` flag is on, no other flags; an empty value is not checked (use `required`); at most 200 characters; pair it with `maxLength` and avoid nested repeats such as `(a+)+`, which can make matching slow; rules that need judgment belong in `description`, which the AI reads before writing.
  - Example JSON: add `{ "name": "color", "type": "text", "maxLength": 7, "pattern": "#[0-9a-f]{6}", "description": "Accent colour as #rrggbb" }` after `category`.
  - "Changing the schema" paragraph: add `Adding or changing a \`pattern\` (or \`maxLength\`, \`min\`, \`max\`) does not re-check existing entries; an entry is checked the next time it is written.`

- [ ] **Step 6: Update `CHANGELOG.md`**: a new section above `## 0.6.0`:

```md
## Unreleased

### Added

- `pattern` on `text`, `textarea` and `markdown` fields: a regular expression the whole value must match, checked on every write. Soft rules still go in the field's `description`. See "Fields" in docs/reference.md.
```

- [ ] **Step 7: Gate, then commit**

Run: `npm run build:worker && npm run typecheck && npm test` → all pass

```bash
git add worker/src/mcp/server.ts worker/test/mcp.test.ts docs/reference.md CHANGELOG.md
git commit -m "docs: pattern in the MCP collection tool, reference and changelog"
```
