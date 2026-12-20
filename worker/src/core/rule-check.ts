// After a field's rules or type change, the stored values stay as they are (nothing is converted or refused). These checks
// say how many no longer fit, so the change is never silent: the rules validateData checks, and `unique`.
import { safeName } from "./collections";
import { sameJson } from "./revisions";
import type { FieldDef } from "./types";
import { validateData } from "./validate";

/** The parts of a definition validateData checks a stored value against. */
const RULE_KEYS = ["type", "maxLength", "pattern", "min", "max", "integer", "options", "multiple"] as const;

/** Whether a stored value of `before` may no longer fit `after`: a rule differs, or a sub-field both lists have does. */
function rulesDiffer(before: FieldDef, after: FieldDef): boolean {
  if (RULE_KEYS.some((k) => !sameJson(before[k] ?? null, after[k] ?? null))) return true;
  if (before.type !== "list") return false;
  const old = new Map((before.fields ?? []).map((f) => [f.name, f]));
  return (after.fields ?? []).some((f) => old.has(f.name) && rulesDiffer(old.get(f.name)!, f));
}

/** Pairs each top-level field of `after` with the field of `before` its values come from (same name, or renamed). */
function counterparts(before: FieldDef[], after: FieldDef[], renames: { from: string; to: string }[]): [FieldDef, FieldDef][] {
  const byName = new Map(before.map((f) => [f.name, f]));
  return after.flatMap((f) => {
    const old = byName.get(renames.find((r) => r.to === f.name)?.from ?? f.name);
    return old ? [[old, f] as [FieldDef, FieldDef]] : [];
  });
}

/** The new definitions of the fields whose stored values must be checked again (a new field holds no value yet). */
export function changedRuleFields(before: FieldDef[], after: FieldDef[], renames: { from: string; to: string }[]): FieldDef[] {
  return counterparts(before, after, renames).filter(([old, f]) => rulesDiffer(old, f)).map(([, f]) => f);
}

/** The fields that become unique, or stay unique under another type: their stored values may repeat. */
export function newlyUniqueFields(before: FieldDef[], after: FieldDef[], renames: { from: string; to: string }[]): FieldDef[] {
  return counterparts(before, after, renames)
    .filter(([old, f]) => f.unique === true && (old.unique !== true || old.type !== f.type))
    .map(([, f]) => f);
}

const n = (x: number) => x.toLocaleString("en-US");
const entries = (x: number) => (x === 1 ? "1 entry" : `${n(x)} entries`);
const firstChecked = (x: number) => (x === 1 ? "the first value checked" : `the first ${n(x)} values checked`);

/** A stored value that is not JSON null (null clears a field, so it is no value). */
const holdsValue = (k: string) => `(json_type(data, '$.${k}') IS NOT NULL AND json_type(data, '$.${k}') != 'null')`;

/**
 * One warning per field (in the order given) whose stored values (trash included) fail its new definition, counted with one
 * query. The entries holding a value of these fields are read oldest first, and the read stops at `cap` entries or once the
 * checked values add up to more than `chars` characters of JSON (a running sum; the entry past either limit is read only to
 * know there is more). A stopped check says "at least" for a field with misfits, for a field without any how many values
 * fit and that the rest were not checked, and for a field none of whose values was read, that its values were not checked.
 */
export async function ruleWarnings(db: D1Database, collectionId: string, fields: FieldDef[], cap: number, chars: number): Promise<string[]> {
  if (fields.length === 0) return [];
  const names = fields.map((f) => safeName(f.name));
  const size = names.map((k) => `COALESCE(length(data -> '$.${k}'), 0)`).join(" + ");
  const { results } = await db
    .prepare(
      `SELECT id, slug, ${names.map((_, i) => `v${i}`).join(", ")}, total FROM (` +
      `SELECT id, slug, created_at, ${names.map((k, i) => `data -> '$.${k}' AS v${i}`).join(", ")}, ${size} AS size, ` +
      `SUM(${size}) OVER (ORDER BY created_at, id) AS total FROM entries ` +
      `WHERE collection_id = ? AND (${names.map(holdsValue).join(" OR ")})) ` +
      `WHERE total - size <= ? ORDER BY created_at, id LIMIT ?`,
    )
    .bind(collectionId, chars, cap + 1).all<Record<string, string | number | null>>();
  const rows = results.filter((r) => (r.total as number) <= chars).slice(0, cap);
  const capped = results.length > rows.length;
  const opts = { enforceRequired: false, ignoreUnknown: true, applyDefaults: false };
  return fields.flatMap((f, i) => {
    let checked = 0;
    const failing: { id: string; slug: string | null }[] = [];
    const messages = new Set<string>();
    for (const row of rows) {
      const raw = row[`v${i}`] as string | null | undefined;
      const value: unknown = raw === null || raw === undefined ? null : JSON.parse(raw);
      if (value === null) continue;
      checked++;
      const { issues } = validateData([f], { [f.name]: value }, opts);
      if (issues.length === 0) continue;
      failing.push({ id: row.id as string, slug: (row.slug as string | null) ?? null });
      for (const issue of issues) messages.add(issue.message);
    }
    if (failing.length === 0) {
      if (!capped) return [];
      if (checked === 0) {
        return [
          `"${f.name}": its stored values (trash included) were not checked against its new definition (the check stopped ` +
          `before it reached one), so some may not fit.`,
        ];
      }
      return [
        `"${f.name}": ${firstChecked(checked)} (trash included) ${checked === 1 ? "fits" : "fit"} its new definition; ` +
        `the remaining values were not checked.`,
      ];
    }
    const [first, ...others] = failing.slice(0, 5);
    const examples = [first!.slug ? `${first!.id} (slug ${JSON.stringify(first!.slug)})` : first!.id, ...others.map((e) => e.id)];
    const who = capped
      ? `at least ${entries(failing.length)} of ${firstChecked(checked)} (trash included)`
      : `${entries(failing.length)} (trash included)`;
    return [
      `"${f.name}": ${who} ${failing.length === 1 ? "holds" : "hold"} a value that does not fit its new definition ` +
      `(${[...messages].join("; ")}), for example ${examples.join(", ")}. Each such entry is refused on its next save until the ` +
      `value is fixed or cleared ("${f.name}": null), and export leaves the value out (listed in dropped).`,
    ];
  });
}

/**
 * One warning per field (in the order given) whose non-empty stored values (text or number, not "") repeat, trash included:
 * one query per field reads the totals and the entries (up to 5, oldest first) of the first repeated value.
 */
export async function uniqueWarnings(db: D1Database, collectionId: string, fields: FieldDef[]): Promise<string[]> {
  const out: string[] = [];
  for (const f of fields) {
    const k = safeName(f.name);
    const value = `json_extract(data, '$.${k}')`;
    const nonEmpty = `(json_type(data, '$.${k}') IN ('integer', 'real') OR (json_type(data, '$.${k}') = 'text' AND ${value} != ''))`;
    const { results } = await db
      .prepare(
        `SELECT g.v AS v, g.groups AS groups, g.entries AS entries, e.id AS id FROM ` +
        `(SELECT v, COUNT(*) OVER () AS groups, SUM(n) OVER () AS entries FROM ` +
        `(SELECT ${value} AS v, COUNT(*) AS n FROM entries WHERE collection_id = ? AND ${nonEmpty} GROUP BY v HAVING COUNT(*) > 1) ` +
        `ORDER BY v LIMIT 1) g ` +
        `JOIN entries e ON e.collection_id = ? AND json_extract(e.data, '$.${k}') = g.v ORDER BY e.created_at, e.id LIMIT 5`,
      )
      .bind(collectionId, collectionId).all<{ v: string | number; groups: number; entries: number; id: string }>();
    const top = results[0];
    if (!top) continue;
    const held = top.groups === 1 ? "1 value is held" : `${n(top.groups)} values are each held`;
    out.push(
      `"${f.name}" is now unique, but ${held} by more than one entry (${n(top.entries)} entries, trash included), for example ` +
      `${typeof top.v === "number" ? String(top.v) : JSON.stringify(top.v)} (${results.map((r) => r.id).join(", ")}). These entries ` +
      `are refused on their next save until only one holds each value, and export keeps each value only on the oldest entry ` +
      `(listed in dropped).`,
    );
  }
  return out;
}
