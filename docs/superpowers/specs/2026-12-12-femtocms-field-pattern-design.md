# Field `pattern` option — design (short)

## Intent

Text values sometimes have hard rules: a slug, a product code, a postal code, a hex colour. Today the only server check on text is `maxLength`. The AI that writes entries reads the collection definition, so most input rules can live in the field's `description` and need no feature at all ("2–3 sentences, no emoji"). But some rules must hold no matter who writes: another AI session, a script on the HTTP API, a CSV import. For those, add one server-checked option: `pattern`, a regular expression.

## Goals / non-goals / anti-goals

- Goal: an owner can say "this text field must match X" and every write path (MCP, HTTP, CLI, import) refuses values that don't, with an error an AI can act on.
- Goal: soft rules stay in `description`. Docs and the MCP tool text say so.
- Non-goals: `minLength` (required + pattern covers it, e.g. `.{3,}`), custom error messages, flags (case-insensitive and so on), client-side checks in the embed, re-checking existing entries when a pattern is added.
- Anti-goal: a validation framework. One option, no rule language beyond the regex.
- Anti-goal: a pattern that can hang the Worker on a crafted value.

## Approaches

1. **Rules only in `description` (no feature).** Zero code, but nothing enforces it; any writer that isn't reading the definition carefully gets through.
2. **`pattern` regex option (chosen).** One key, standard regex syntax that every AI already knows, enforced in the one shared validator.
3. **Named formats (`format: "slug" | "email" | "url" ...`).** Friendlier, but a growing list to maintain and never general enough; a regex covers all of them.

The user chose 2, with soft rules staying in `description`.

## Decisions (my calls, open to correction)

- **Where it applies:** `pattern?: string` on a field, allowed on `text`, `textarea`, `markdown` (the same types as `maxLength`). On any other type the collection definition is rejected (`validation_failed`, path `fields[i].pattern`).
- **Full match:** the value must match the whole pattern. The server compiles `new RegExp("^(?:" + pattern + ")$", "u")`. Owners write `[a-z0-9-]+`, not `^[a-z0-9-]+$` (writing the anchors anyway still works). No flags option.
- **Checked when the collection is saved:** an invalid regex, or one longer than 200 characters, rejects the definition with `validation_failed` at `fields[i].pattern`. A `default` must match the pattern (the existing `checkDefault` path already runs the value checker).
- **Empty string is not checked.** `""` already counts as "no value" for `required`; an optional field may stay blank. `required: true` is how to forbid blank.
- **Order:** type check, then `maxLength`, then `pattern`. So when `maxLength` is set, the regex only ever runs on bounded input.
- **ReDoS:** the 200-char cap on the pattern, the maxLength-first order, and the Workers CPU limit as the backstop. Only owners define collections. Docs advise pairing `pattern` with `maxLength` and avoiding nested repeats like `(a+)+`. No regex-safety analyser (anti-goal: framework).
- **Error shape:** message `does not match the pattern`, `expected` = `string matching /<pattern>/` (with the max-chars text when `maxLength` is set, e.g. `string (max 40 chars) matching /[a-z0-9-]+/`), `received` = the value, cut to its first 100 characters plus `…` when longer (a markdown body should not be echoed back whole).
- **Existing entries are not re-checked** when a pattern is added or changed — same rule as every other schema change (docs/reference.md "schema changes"). A later write of that entry is checked.
- **Surfaces to update:** `FieldDef` type, the zod field schema, `checkFields`, the `text` checker and `expectedOf`, the MCP `create_collection`/`update_collection` field list (server.ts:186) plus one line telling the AI "put soft rules in `description`, hard rules in `pattern`", docs/reference.md (field options table, an example, the ReDoS advice), CHANGELOG (next version, under Added). The CLI `--field name:type[:required]` shorthand stays as is; `pattern` is set through `--file` JSON.

## Left to the builder

- Where the compiled regex is cached (per call is fine; a small Map keyed by pattern if it shows up in profiles).
- Exact test placement, following the existing validate/collection-def tests.
