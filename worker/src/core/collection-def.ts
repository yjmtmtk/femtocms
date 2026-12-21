import { z } from "zod";
import { FemtoError, type Issue } from "./errors";
import { HREF_MAX_LENGTH, HREF_PROPERTIES, hrefProblem, hrefUnknown } from "./href";
import { COLLECTION_NAME_RE, FIELD_NAME_RE, RESERVED_COLLECTION_NAMES } from "./ids";
import type { CollectionInput, FieldDef } from "./types";
import { BUILTIN_KEYS, indexOrder, indexableField } from "./query";
import { UNIQUE_TYPES } from "./unique";
import { PATTERN_MAX_LENGTH, PATTERN_TYPES, validateData } from "./validate";

const FIELD_TYPES = [
  "text", "textarea", "markdown", "number", "boolean", "datetime",
  "select", "image", "file", "reference", "list", "json",
] as const;

/** One `accept` entry: `type/subtype`, `type/*` or `.ext`. */
const ACCEPT_RE = /^(?:[a-z0-9][a-z0-9!#$&^_.+-]*\/(?:\*|[a-z0-9][a-z0-9!#$&^_.+-]*)|\.[a-z0-9][a-z0-9_+-]*)$/i;

// Entry-level keys that field names must not shadow.
const RESERVED_FIELD_NAMES = ["id", "slug", "status"];

/** At most this many fields of a collection may have an index: each one costs a write per entry write. */
export const MAX_INDEXES = 5;

const FIELD_NAME_MESSAGE = "Field name must start with a letter and use only letters, digits and underscores, up to 40 characters";

const fieldSchema = z.strictObject({
  name: z.string().regex(FIELD_NAME_RE, FIELD_NAME_MESSAGE),
  type: z.enum(FIELD_TYPES),
  label: z.string().optional(),
  description: z.string().optional(),
  required: z.boolean().optional(),
  default: z.unknown().optional(),
  maxLength: z.number().int().positive().optional(),
  pattern: z.string().optional(),
  unique: z.boolean().optional(),
  index: z.union([z.boolean(), z.strictObject({ sort: z.string() })]).optional(),
  balance: z.strictObject({ by: z.string().optional(), min: z.number().int().optional(), max: z.number().int().optional() }).optional(),
  min: z.number().optional(),
  max: z.number().optional(),
  integer: z.boolean().optional(),
  options: z.array(z.string()).optional(),
  multiple: z.boolean().optional(),
  accept: z.array(z.string()).optional(),
  maxSize: z.number().int().positive().optional(),
  collection: z.string().optional(),
  // Update only, top level only: collections.ts moves the values and never stores it. It must match FIELD_NAME_RE: it goes into JSON paths.
  renamedFrom: z.string().regex(FIELD_NAME_RE, FIELD_NAME_MESSAGE).optional(),
  get fields() {
    return z.array(fieldSchema).optional();
  },
});

const baseShape = {
  label: z.string().optional(),
  description: z.string().optional(),
  kind: z.enum(["list", "single"]).optional(),
  public: z.boolean().optional(),
  restricted: z.boolean().optional(),
  href: z.string().nullable().optional(),
};
const nameSchema = z.string().regex(COLLECTION_NAME_RE, "Collection name must start with a lowercase letter and use only lowercase letters, digits and hyphens, up to 40 characters");

const createSchema = z.strictObject({ name: nameSchema, ...baseShape, fields: z.array(fieldSchema) });
// `name` is accepted so callers can echo the whole definition back; collections.ts rejects an actual rename.
const updateSchema = z.strictObject({ name: nameSchema.optional(), ...baseShape, fields: z.array(fieldSchema).optional() });

export function pathToString(path: ReadonlyArray<PropertyKey>): string {
  let out = "";
  for (const seg of path) {
    out += typeof seg === "number" ? `[${seg}]` : out ? `.${String(seg)}` : String(seg);
  }
  return out;
}

export function zodIssues(error: z.ZodError): Issue[] {
  return error.issues.map((i) => {
    const issue: Issue = { path: pathToString(i.path), message: i.message };
    if (i.code === "invalid_type") issue.expected = i.expected;
    else if (i.code === "invalid_value") issue.expected = i.values.map(String).join(" | ");
    return issue;
  });
}

const NESTED_RENAME_MESSAGE = "renamedFrom applies only to top-level fields, not to fields inside a list";
const NESTED_RENAME_HINT =
  "To rename a field inside a list, rewrite the entries: change the list field's definition, then send each entry's list with the new key (entries update, or update_entry over MCP).";

/** The fields without `renamedFrom` (an update instruction, never part of a stored definition). */
export function withoutRenamedFrom(fields: FieldDef[]): FieldDef[] {
  return fields.map(({ renamedFrom: _renamedFrom, ...f }) => f);
}

/**
 * What a definition made before 0.24.0 may carry that a new one may not: an import may carry any ("all"), an update what
 * the stored definition (its fields) has. Markdown inside a list is kept (never rendered to HTML, so new definitions are
 * refused); an `index` that 0.23 allowed and no list can use (on a multiple reference, image or file field, or sorting
 * by one) is dropped.
 */
export type Legacy = "all" | FieldDef[] | undefined;

const keptListMarkdown = (keep: Legacy, list: FieldDef, child: string): boolean =>
  keep === "all" || (keep !== undefined && keep.some((f) =>
    f.type === "list" && (f.name === list.name || f.name === list.renamedFrom) &&
    (f.fields ?? []).some((c) => c.type === "markdown" && c.name === child)));

const MULTIPLE_ID_TYPES: readonly string[] = ["reference", "image", "file"];
const multipleId = (f: FieldDef | undefined): boolean => f !== undefined && f.multiple === true && MULTIPLE_ID_TYPES.includes(f.type);

/** An index 0.23 allowed that no list can use: on a multiple reference, image or file field, or sorting by one. */
function deadIndex(f: FieldDef, top: FieldDef[]): boolean {
  if (!f.index) return false;
  if (multipleId(f)) return true;
  if (typeof f.index !== "object") return false;
  return f.index.sort.split(",").some((k) => multipleId(top.find((t) => t.name === k.trim().replace(/^-/, ""))));
}

const sameIndex = (a: FieldDef["index"], b: FieldDef["index"]): boolean =>
  a === b || (typeof a === "object" && typeof b === "object" && a !== null && b !== null && a.sort === b.sort);

/**
 * Drops the dead indexes a legacy definition carries: any on an import, and on an update only one equal to the stored
 * field's (the 0.23 leftover sent back). A new or changed index that is dead is left in, so checkFields refuses it.
 */
function dropDeadIndexes(fields: FieldDef[], keep: Legacy): void {
  if (keep === undefined) return;
  for (const f of fields) {
    if (!deadIndex(f, fields)) continue;
    if (keep === "all" || keep.some((k) => (k.name === f.name || k.name === f.renamedFrom) && sameIndex(k.index, f.index))) delete f.index;
  }
}

/** Cross-field rules zod's shape check cannot express. `base` is the path prefix of `fields`; `top` is the top-level list (index.sort keys resolve against it). */
function checkFields(fields: FieldDef[], base: string, nested: boolean, issues: Issue[], top: FieldDef[] = fields, keep?: Legacy): void {
  const seen = new Set<string>();
  fields.forEach((f, i) => {
    const at = (key: string) => `${base}[${i}].${key}`;
    if (seen.has(f.name)) issues.push({ path: at("name"), message: `Field name "${f.name}" is duplicated` });
    seen.add(f.name);
    if (nested && f.renamedFrom !== undefined) issues.push({ path: at("renamedFrom"), message: NESTED_RENAME_MESSAGE });
    if (!nested && RESERVED_FIELD_NAMES.includes(f.name)) {
      issues.push({ path: at("name"), message: `Field name "${f.name}" is reserved`, expected: `any name except ${RESERVED_FIELD_NAMES.join(", ")}` });
    }
    if (f.type === "select" && !f.options?.length) {
      issues.push({ path: at("options"), message: "select requires options (an array of strings)", expected: "string[]" });
    }
    if (f.type === "reference" && !f.collection) {
      issues.push({ path: at("collection"), message: "reference requires collection (the name of the referenced collection)", expected: "string" });
    }
    if (f.type === "list") {
      if (!f.fields) {
        issues.push({ path: at("fields"), message: "list requires fields (the nested field definitions)", expected: "FieldDef[]" });
      } else {
        f.fields.forEach((child, j) => {
          if (child.type === "list") {
            issues.push({ path: `${at("fields")}[${j}].type`, message: "A list field cannot be nested inside another list field" });
          }
          if (child.type === "markdown" && !keptListMarkdown(keep, f, child.name)) {
            issues.push({
              path: `${at("fields")}[${j}].type`, received: "markdown",
              message: "A markdown field cannot be inside a list field: Markdown inside a list is not rendered to HTML",
              expected: "textarea (plain text, line breaks kept), or a collection of its own (a markdown field there) referenced from here",
            });
          }
        });
        checkFields(f.fields, at("fields"), true, issues, top);
      }
    }
    if (f.accept !== undefined) {
      if (f.type !== "file") {
        issues.push({ path: at("accept"), message: "accept applies only to file fields" });
      } else {
        f.accept.forEach((entry, j) => {
          if (!ACCEPT_RE.test(entry)) {
            issues.push({ path: `${at("accept")}[${j}]`, message: `"${entry}" is not a media type pattern`, expected: "type/subtype (application/pdf), type/* (image/*) or .ext (.zip)", received: entry });
          }
        });
      }
    }
    if (f.maxSize !== undefined && f.type !== "file" && f.type !== "image") {
      issues.push({ path: at("maxSize"), message: "maxSize applies only to file and image fields" });
    }
    if (f.unique === true && !UNIQUE_TYPES.includes(f.type)) {
      issues.push({ path: at("unique"), message: "unique applies only to text and number fields" });
    } else if (f.unique === true && nested) {
      issues.push({ path: at("unique"), message: "unique applies only to top-level fields, not to fields inside a list" });
    }
    if (f.index) checkIndex(f, at("index"), nested, top, issues);
    if (f.balance) checkBalance(f, at("balance"), nested, top, issues);
    const patternIssue = f.pattern === undefined ? undefined : checkPattern(f);
    if (patternIssue) issues.push({ path: at("pattern"), ...patternIssue });
    if (f.default !== undefined && !patternIssue) checkDefault(f, at("default"), issues);
  });
}

/** A truthy `index`: a field a list can filter with `=`, not named like a built-in list key, and a `sort` that resolves. */
function checkIndex(f: FieldDef, path: string, nested: boolean, top: FieldDef[], issues: Issue[]): void {
  if (nested) {
    issues.push({ path, message: "index applies only to top-level fields, not to fields inside a list" });
  } else if (!indexableField(f)) {
    issues.push({ path, message: "index applies only to fields a list can filter with =: text, textarea, markdown, number, boolean, datetime, select, image, file, reference (not multiple)" });
  } else if (BUILTIN_KEYS.includes(f.name)) {
    issues.push({
      path,
      message: `"${f.name}" is also a built-in list key: filter[${f.name}] and sort=${f.name} read the entry's own ${f.name}, so an index on this field would never be used. Rename the field to index it`,
    });
  } else if (typeof f.index === "object") {
    const sort = f.index.sort;
    try {
      if (indexOrder(top, sort).keys.length === 0) {
        issues.push({ path: `${path}.sort`, message: "index.sort names no keys", expected: 'a sort= value such as "-recommended,-publishedAt", or index: true for the default order', received: sort });
      }
    } catch (e) {
      if (!(e instanceof FemtoError)) throw e;
      issues.push({ path: `${path}.sort`, message: e.message, expected: e.hint, received: sort });
    }
  }
}

/** A `balance`: on a top-level integer number field; `by` (when given) names another top-level reference or select field, not multiple. */
function checkBalance(f: FieldDef, path: string, nested: boolean, top: FieldDef[], issues: Issue[]): void {
  const b = f.balance!;
  if (nested) {
    issues.push({ path, message: "balance applies only to top-level fields, not to fields inside a list" });
    return;
  }
  if (f.type !== "number") {
    issues.push({ path, message: "balance applies only to number fields" });
    return;
  }
  if (f.integer !== true) issues.push({ path, message: "balance needs integer: true (sums stay exact)" });
  if (b.min === undefined && b.max === undefined) {
    issues.push({ path, message: "balance needs min, max or both" });
  } else if (b.min !== undefined && b.max !== undefined && b.max < b.min) {
    issues.push({ path: `${path}.max`, message: `must be at least balance.min (${b.min})`, received: String(b.max) });
  }
  if (b.by === undefined) return;
  const target = top.find((t) => t.name === b.by);
  const renamed = top.find((t) => t.renamedFrom === b.by && t.name !== b.by);
  if (!target && renamed) {
    issues.push({ path: `${path}.by`, message: `"${b.by}" is renamed to "${renamed.name}" in this update: set balance.by to "${renamed.name}"` });
  } else if (!target) {
    issues.push({ path: `${path}.by`, message: `There is no field "${b.by}" in this collection` });
  } else if (target === f) {
    issues.push({ path: `${path}.by`, message: "balance.by cannot be the balance field itself" });
  } else if (!(target.type === "reference" || target.type === "select") || target.multiple) {
    issues.push({ path: `${path}.by`, message: "balance.by must name a reference or select field (not multiple)" });
  }
}

/** The first problem with a field's `pattern`, if any. */
function checkPattern(f: FieldDef): Omit<Issue, "path"> | undefined {
  if (!PATTERN_TYPES.includes(f.type)) return { message: "pattern applies only to text, textarea and markdown fields" };
  if (f.pattern === "") return { message: "pattern is empty", expected: "a non-empty regular expression" };
  if (f.pattern!.length > PATTERN_MAX_LENGTH) {
    return { message: `pattern is longer than ${PATTERN_MAX_LENGTH} characters`, expected: `a regular expression of at most ${PATTERN_MAX_LENGTH} characters` };
  }
  try {
    // Compile it alone first: a stray ")" can pair with the added "(?:" and compile only when wrapped.
    new RegExp(f.pattern!, "u");
  } catch (e) {
    return { message: `pattern is not a valid regular expression: ${(e as Error).message}`, expected: "a JavaScript regular expression (u flag; anchors are added)" };
  }
  return undefined;
}

/** A default must pass the field's own validator (existence of media / entries is not checked: it may change later). */
function checkDefault(f: FieldDef, path: string, issues: Issue[]): void {
  const { default: value, required: _required, ...field } = f;
  const r = validateData([field as FieldDef], { [f.name]: value }, { enforceRequired: false, applyDefaults: false });
  const prefix = `data.${f.name}`; // field names have no dots or brackets, so the rest is the path inside the value
  for (const issue of r.issues) issues.push({ ...issue, path: path + issue.path.slice(prefix.length) });
}

/**
 * What is wrong with the placeholders of `href` (shape-valid) when the collection's top-level fields are `fieldNames`.
 * `explain` may give a name its own message (an update that renames or removes the field); the rest share one.
 */
export function hrefNameIssues(href: string, fieldNames: string[], explain?: (name: string) => string | undefined): Issue[] {
  const unknown = hrefUnknown(href, fieldNames);
  if (unknown === "unbalanced") return [{ path: "href", message: 'href has a "{" or "}" outside a placeholder such as {slug}', received: href }];
  const issues: Issue[] = [];
  const rest: string[] = [];
  for (const name of unknown) {
    const message = explain?.(name);
    if (message) issues.push({ path: "href", message, received: href });
    else rest.push(name);
  }
  if (rest.length > 0) {
    issues.push({
      path: "href", received: href,
      message: `href names something the collection does not have: ${rest.map((n) => `{${n}}`).join(", ")}. ` +
        `href takes the collection's top-level field names and the entry properties ${HREF_PROPERTIES.join(", ")}`,
    });
  }
  return issues;
}

/** `keep`: what a definition made before 0.24.0 may carry (see Legacy). */
export function parseCollectionInput(input: unknown, mode: "create", keep?: Legacy): CollectionInput;
export function parseCollectionInput(input: unknown, mode: "update", keep?: Legacy): Partial<CollectionInput>;
export function parseCollectionInput(input: unknown, mode: "create" | "update", keep?: Legacy): CollectionInput | Partial<CollectionInput> {
  const parsed = (mode === "create" ? createSchema : updateSchema).safeParse(input);
  if (!parsed.success) {
    throw new FemtoError("validation_failed", "Invalid collection definition", { issues: zodIssues(parsed.error) });
  }
  const value = parsed.data as Partial<CollectionInput>;
  const issues: Issue[] = [];
  if (value.name !== undefined && RESERVED_COLLECTION_NAMES.includes(value.name)) {
    issues.push({ path: "name", message: `"${value.name}" is a reserved name and cannot be used`, expected: `any name except ${RESERVED_COLLECTION_NAMES.join(", ")}` });
  }
  if (typeof value.href === "string") {
    const problem = hrefProblem(value.href);
    if (problem) {
      issues.push({
        path: "href", message: problem, received: value.href,
        expected: `an absolute http(s) URL of at most ${HREF_MAX_LENGTH} characters, e.g. https://example.com/news/{slug}`,
      });
    } else if (mode === "create") {
      issues.push(...hrefNameIssues(value.href, (value.fields ?? []).map((f) => f.name)));
    }
  }
  if (value.fields) {
    dropDeadIndexes(value.fields, keep);
    checkFields(value.fields, "fields", false, issues, value.fields, keep);
    const indexed = value.fields.filter((f) => f.index).length;
    if (indexed > MAX_INDEXES) {
      issues.push({ path: "fields", message: `At most ${MAX_INDEXES} fields may have an index (this definition has ${indexed})`, expected: `at most ${MAX_INDEXES}` });
    }
    const first = value.fields.findIndex((f) => f.balance);
    if (first >= 0) {
      value.fields.forEach((f, i) => {
        if (i > first && f.balance) issues.push({ path: `fields[${i}].balance`, message: `Only one field of a collection may have a balance (fields[${first}] has one)` });
      });
      if (mode === "create" && value.kind === "single") {
        issues.push({ path: "kind", message: `A single collection cannot hold a ledger (fields[${first}] has a balance)` });
      }
    }
  }
  if (issues.length) {
    const hint = issues.some((i) => i.message === NESTED_RENAME_MESSAGE) ? NESTED_RENAME_HINT : undefined;
    throw new FemtoError("validation_failed", "Invalid collection definition", { issues, ...(hint ? { hint } : {}) });
  }
  // A create has nothing to rename from.
  if (mode === "create" && value.fields) value.fields = withoutRenamedFrom(value.fields);
  return value;
}
