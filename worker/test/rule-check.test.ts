import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createCtx, type Ctx } from "../src/core/context";
import { createCollection, updateCollection } from "../src/core/collections";
import { createEntry } from "../src/core/entries";
import { ruleWarnings } from "../src/core/rule-check";
import { trashEntry } from "../src/core/trash";
import type { FieldDef } from "../src/core/types";
import { countingDb } from "./fixtures/count-db";

// Every call of now() is a second later, so entries are created in the order the test writes them.
let clock = Date.UTC(2026, 0, 1);
const admin = (db?: D1Database): Ctx => ({
  ...createCtx(db ? { ...env, DB: db } : env, "https://cms.test", "admin"),
  now: () => new Date((clock += 1000)),
});

const stored = async (id: string) =>
  JSON.parse((await env.DB.prepare("SELECT data FROM entries WHERE id = ?").bind(id).first<{ data: string }>())!.data) as unknown;
const setRaw = (id: string, path: string, jsonValue: string) =>
  env.DB.prepare("UPDATE entries SET data = json_set(data, ?, json(?)) WHERE id = ?").bind(path, jsonValue, id).run();

/** The start of the rule query and of the duplicate query (countingDb keeps the first 40 characters of each call). */
const RULE_QUERY = /^SELECT id, slug, v0|^SELECT g\.v/;

const title: FieldDef = { name: "title", type: "text" };

/** A size budget (characters of checked values) no test reaches unless it means to. */
const BIG = 1_000_000_000;

/** The warning for `field` when the check stopped at its limit and none of the `m` values read fails. */
const unchecked = (field: string, m: string) =>
  m === "1"
    ? `"${field}": the first value checked (trash included) fits its new definition; the remaining values were not checked.`
    : `"${field}": the first ${m} values checked (trash included) fit its new definition; the remaining values were not checked.`;

/** The warning for `field` when the check stopped before it read any of its values. */
const noneChecked = (field: string) =>
  `"${field}": its stored values (trash included) were not checked against its new definition (the check stopped before it ` +
  `reached one), so some may not fit.`;

/** The warning for `field` when `n` entries (not capped) hold a value that does not fit. */
const misfit = (field: string, n: number, messages: string, examples: string) =>
  `"${field}": ${n === 1 ? "1 entry (trash included) holds" : `${n} entries (trash included) hold`} a value that does not fit its ` +
  `new definition (${messages}), for example ${examples}. Each such entry is refused on its next save until the value is fixed ` +
  `or cleared ("${field}": null), and export leaves the value out (listed in dropped).`;

/** Creates `name` with `fields` (plus title) and one entry per value of `field` (undefined: no value); returns the ids. */
async function seed(name: string, field: FieldDef, values: unknown[]): Promise<string[]> {
  await createCollection(admin(), { name, fields: [title, field] });
  const ids: string[] = [];
  for (const [i, v] of values.entries()) {
    const data = v === undefined ? { title: `T${i}` } : { title: `T${i}`, [field.name]: v };
    ids.push((await createEntry(admin(), name, { data })).id);
  }
  return ids;
}

describe("a rule or type change warns with a count of stored values that no longer fit", () => {
  it("a tightened pattern warns with the count, the messages and up to 5 examples", async () => {
    await createCollection(admin(), { name: "products", fields: [title, { name: "sku", type: "text" }] });
    const first = await createEntry(admin(), "products", { slug: "spring-sale", data: { title: "A", sku: "bad" } });
    await createEntry(admin(), "products", { data: { title: "fits", sku: "AB-1" } });
    await createEntry(admin(), "products", { data: { title: "none" } });
    const rest = [];
    for (const sku of ["TOOLONG-123", "x", "y", "ABCDEF-99", "z", "zz"]) {
      rest.push((await createEntry(admin(), "products", { data: { title: "B", sku } })).id);
    }
    await trashEntry(admin(), "products", rest[5]!);
    const u = await updateCollection(admin(), "products", {
      fields: [title, { name: "sku", type: "text", pattern: "[A-Z]+-[0-9]+", maxLength: 6 }],
    });
    expect(u.warnings).toStrictEqual([
      `"sku": 7 entries (trash included) hold a value that does not fit its new definition (does not match the pattern; too long), ` +
      `for example ${first.id} (slug "spring-sale"), ${rest[0]}, ${rest[1]}, ${rest[2]}, ${rest[3]}. Each such entry is refused on ` +
      `its next save until the value is fixed or cleared ("sku": null), and export leaves the value out (listed in dropped).`,
    ]);
  });

  it("min and max", async () => {
    const ids = await seed("stock", { name: "qty", type: "number" }, [5, -1, 20]);
    const u = await updateCollection(admin(), "stock", { fields: [title, { name: "qty", type: "number", min: 0, max: 10 }] });
    expect(u.warnings).toStrictEqual([misfit("qty", 2, "must be >= 0; must be <= 10", `${ids[1]}, ${ids[2]}`)]);
  });

  it("integer", async () => {
    const ids = await seed("stock", { name: "qty", type: "number" }, [1.5, 2]);
    const u = await updateCollection(admin(), "stock", { fields: [title, { name: "qty", type: "number", integer: true }] });
    expect(u.warnings).toStrictEqual([misfit("qty", 1, "must be an integer", ids[0]!)]);
  });

  it("options of a single select", async () => {
    const ids = await seed("posts", { name: "kind", type: "select", options: ["a", "b", "c"] }, ["a", "c"]);
    const u = await updateCollection(admin(), "posts", { fields: [title, { name: "kind", type: "select", options: ["a", "b"] }] });
    expect(u.warnings).toStrictEqual([misfit("kind", 1, "not an allowed option", ids[1]!)]);
  });

  it("options of a multiple select", async () => {
    const ids = await seed("posts", { name: "tags", type: "select", multiple: true, options: ["a", "b", "c"] }, [["a", "c"], ["a"]]);
    const u = await updateCollection(admin(), "posts", { fields: [title, { name: "tags", type: "select", multiple: true, options: ["a", "b"] }] });
    expect(u.warnings).toStrictEqual([misfit("tags", 1, "not an allowed option", ids[0]!)]);
  });

  it("multiple turned off: an array no longer fits", async () => {
    const ids = await seed("posts", { name: "tags", type: "select", multiple: true, options: ["a", "b"] }, [["a"], undefined]);
    const u = await updateCollection(admin(), "posts", { fields: [title, { name: "tags", type: "select", options: ["a", "b"] }] });
    expect(u.warnings).toStrictEqual([misfit("tags", 1, "not an allowed option", ids[0]!)]);
  });

  it("a type change keeps the values and counts those that do not fit the new type", async () => {
    const ids = await seed("posts", { name: "price", type: "text" }, ["12", "abc"]);
    const u = await updateCollection(admin(), "posts", { fields: [title, { name: "price", type: "number" }] });
    expect(u.warnings).toStrictEqual([misfit("price", 2, "must be a finite number", `${ids[0]}, ${ids[1]}`)]);
    expect(await stored(ids[0]!)).toStrictEqual({ title: "T0", price: "12" });
    expect(await stored(ids[1]!)).toStrictEqual({ title: "T1", price: "abc" });
  });

  it("a tightened sub-field of a list is counted under the list", async () => {
    const items = (sub: FieldDef): FieldDef => ({ name: "items", type: "list", fields: [{ name: "label", type: "text" }, sub] });
    const ids = await seed("orders", items({ name: "sku", type: "text" }), [[{ sku: "short" }], [{ label: "x" }, { sku: "waytoolong" }]]);
    const u = await updateCollection(admin(), "orders", { fields: [title, items({ name: "sku", type: "text", maxLength: 5 })] });
    expect(u.warnings).toStrictEqual([misfit("items", 1, "too long", ids[1]!)]);
  });

  it("a loosened rule warns nothing, and a label change runs no rule query", async () => {
    await seed("products", { name: "sku", type: "text", maxLength: 5 }, ["abc", "de"]);
    // A changed rule is checked against the whole new definition, so a loosened one runs the query and counts nothing.
    const checked = countingDb(env.DB);
    const loosened = await updateCollection(admin(checked.db), "products", { fields: [title, { name: "sku", type: "text", maxLength: 50 }] });
    expect(loosened.warnings).toBeUndefined();
    expect(checked.calls.filter((c) => RULE_QUERY.test(c))).toHaveLength(1);
    const counted = countingDb(env.DB);
    const relabeled = await updateCollection(admin(counted.db), "products", {
      fields: [{ ...title, label: "Title" }, { name: "sku", type: "text", maxLength: 50, label: "SKU", description: "Stock code" }],
    });
    expect(relabeled.warnings).toBeUndefined();
    expect(counted.calls.filter((c) => RULE_QUERY.test(c))).toStrictEqual([]);
  });

  it("stored null and absent values are not counted", async () => {
    const ids = await seed("products", { name: "sku", type: "text" }, ["toolong", "ok", undefined, "toolong2"]);
    await setRaw(ids[3]!, "$.sku", "null");
    const u = await updateCollection(admin(), "products", { fields: [title, { name: "sku", type: "text", maxLength: 3 }] });
    expect(u.warnings).toStrictEqual([misfit("sku", 1, "too long", ids[0]!)]);
  });

  it("the count includes the trash", async () => {
    const ids = await seed("products", { name: "sku", type: "text" }, ["toolong", "ok"]);
    await trashEntry(admin(), "products", ids[0]!);
    const u = await updateCollection(admin(), "products", { fields: [title, { name: "sku", type: "text", maxLength: 3 }] });
    expect(u.warnings).toStrictEqual([misfit("sku", 1, "too long", ids[0]!)]);
    expect(u.warnings![0]).toContain("(trash included)");
  });

  it("1 entry is singular", async () => {
    const ids = await seed("products", { name: "sku", type: "text" }, ["toolong"]);
    const u = await updateCollection(admin(), "products", { fields: [title, { name: "sku", type: "text", maxLength: 3 }] });
    expect(u.warnings).toStrictEqual([
      `"sku": 1 entry (trash included) holds a value that does not fit its new definition (too long), for example ${ids[0]}. ` +
      `Each such entry is refused on its next save until the value is fixed or cleared ("sku": null), and export leaves the value ` +
      `out (listed in dropped).`,
    ]);
  });

  it("a rename with a rule change checks under the new name", async () => {
    const ids = await seed("products", { name: "code", type: "text" }, ["toolong", "ok"]);
    const u = await updateCollection(admin(), "products", {
      fields: [title, { name: "sku", type: "text", maxLength: 3, renamedFrom: "code" }],
    });
    expect(u.warnings).toStrictEqual([misfit("sku", 1, "too long", ids[0]!)]);
  });

  it("only the first `cap` values are checked: the count says at least", async () => {
    const def: FieldDef = { name: "sku", type: "text", maxLength: 3 };
    const c = await createCollection(admin(), { name: "products", fields: [title, { name: "sku", type: "text" }] });
    await seed("other", { name: "sku", type: "text" }, ["long0"]); // another collection's entries are never read
    const made: string[] = [];
    for (const sku of ["long1", "long2", "long3", "long4", "long5"]) made.push((await createEntry(admin(), "products", { data: { sku } })).id);
    expect(await ruleWarnings(env.DB, c.id, [def], 3, BIG)).toStrictEqual([
      `"sku": at least 3 entries of the first 3 values checked (trash included) hold a value that does not fit its new definition ` +
      `(too long), for example ${made[0]}, ${made[1]}, ${made[2]}. Each such entry is refused on its next save until the value is ` +
      `fixed or cleared ("sku": null), and export leaves the value out (listed in dropped).`,
    ]);
    expect(await ruleWarnings(env.DB, c.id, [def], 1, BIG)).toStrictEqual([
      `"sku": at least 1 entry of the first value checked (trash included) holds a value that does not fit its new definition ` +
      `(too long), for example ${made[0]}. Each such entry is refused on its next save until the value is ` +
      `fixed or cleared ("sku": null), and export leaves the value out (listed in dropped).`,
    ]);
    expect(await ruleWarnings(env.DB, c.id, [def], 5, BIG)).toStrictEqual([misfit("sku", 5, "too long", made.join(", "))]);
    expect(await ruleWarnings(env.DB, c.id, [], 5, BIG)).toStrictEqual([]);
  });

  it("a check that stops at its limit without a misfit says so, per field", async () => {
    const sku: FieldDef = { name: "sku", type: "text", maxLength: 3 };
    const code: FieldDef = { name: "code", type: "text", maxLength: 3 };
    const c = await createCollection(admin(), { name: "products", fields: [title, { name: "sku", type: "text" }, { name: "code", type: "text" }] });
    const made: string[] = [];
    for (const data of [{ sku: "ok1", code: "c1" }, { sku: "toolong" }, { sku: "ok3", code: "c3" }, { code: "c4" }]) {
      made.push((await createEntry(admin(), "products", { data })).id);
    }
    expect(await ruleWarnings(env.DB, c.id, [code], 2, BIG)).toStrictEqual([unchecked("code", "2")]);
    expect(await ruleWarnings(env.DB, c.id, [sku, code], 2, BIG)).toStrictEqual([
      `"sku": at least 1 entry of the first 2 values checked (trash included) holds a value that does not fit its new definition ` +
      `(too long), for example ${made[1]}. Each such entry is refused on its next save until the value is fixed or cleared ` +
      `("sku": null), and export leaves the value out (listed in dropped).`,
      unchecked("code", "1"),
    ]);
    // Not stopped: nothing to say about the fields that fit.
    expect(await ruleWarnings(env.DB, c.id, [code], 4, BIG)).toStrictEqual([]);
    expect(await ruleWarnings(env.DB, c.id, [sku, code], 4, BIG)).toStrictEqual([misfit("sku", 1, "too long", made[1]!)]);
  });

  it("the check also stops at a size budget: the characters of the values read", async () => {
    const def: FieldDef = { name: "sku", type: "text", maxLength: 3 };
    const c = await createCollection(admin(), { name: "products", fields: [title, { name: "sku", type: "text" }] });
    const made: string[] = [];
    // Each stored value is 7 characters of JSON ("long1" with its quotes).
    for (const sku of ["long1", "long2", "long3", "long4", "long5"]) made.push((await createEntry(admin(), "products", { data: { sku } })).id);
    const atLeast = (k: number) =>
      `"sku": at least ${k} entries of the first ${k} values checked (trash included) hold a value that does not fit its new ` +
      `definition (too long), for example ${made.slice(0, k).join(", ")}. Each such entry is refused on its next save until the ` +
      `value is fixed or cleared ("sku": null), and export leaves the value out (listed in dropped).`;
    expect(await ruleWarnings(env.DB, c.id, [def], 1000, 21)).toStrictEqual([atLeast(3)]);
    expect(await ruleWarnings(env.DB, c.id, [def], 1000, 27)).toStrictEqual([atLeast(3)]);
    expect(await ruleWarnings(env.DB, c.id, [def], 1000, 14)).toStrictEqual([atLeast(2)]);
    expect(await ruleWarnings(env.DB, c.id, [def], 1000, 35)).toStrictEqual([misfit("sku", 5, "too long", made.join(", "))]);
    // A first value larger than the whole budget is not read: the check says plainly that the values were not checked.
    expect(await ruleWarnings(env.DB, c.id, [def], 1000, 6)).toStrictEqual([noneChecked("sku")]);
    const fits: FieldDef = { name: "sku", type: "text", maxLength: 10 };
    expect(await ruleWarnings(env.DB, c.id, [fits], 1000, 21)).toStrictEqual([unchecked("sku", "3")]);
  });

  it("numbers in the warning are written with thousands separators", async () => {
    const c = await createCollection(admin(), { name: "products", fields: [title, { name: "sku", type: "text" }] });
    await env.DB.prepare(
      "WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 1000) " +
      "INSERT INTO entries (id, collection_id, status, data, created_at, updated_at) " +
      "SELECT printf('e_%012d', i), ?, 'draft', json_object('sku', 'long' || i), '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z' FROM n",
    ).bind(c.id).run();
    const [w] = await ruleWarnings(env.DB, c.id, [{ name: "sku", type: "text", maxLength: 3 }], 1000, BIG);
    expect(w).toMatch(/^"sku": at least 1,000 entries of the first 1,000 values checked \(trash included\) hold a value .* for example e_000000000000, e_000000000001, /);
    const [all] = await ruleWarnings(env.DB, c.id, [{ name: "sku", type: "text", maxLength: 3 }], 2000, BIG);
    expect(all).toMatch(/^"sku": 1,001 entries \(trash included\) hold /);
    expect(await ruleWarnings(env.DB, c.id, [{ name: "sku", type: "text", maxLength: 10 }], 1000, BIG)).toStrictEqual([unchecked("sku", "1,000")]);
  });

  it("a check that fails after the saved update warns instead of answering an error", async () => {
    await seed("products", { name: "sku", type: "text" }, ["toolong"]);
    // A D1 binding whose rule query fails: every other statement is the real one.
    const failing = new Proxy(env.DB, {
      get(t, p) {
        if (p === "prepare") {
          return (sql: string) => {
            if (!RULE_QUERY.test(sql)) return t.prepare(sql);
            const refused = { bind: () => refused, all: () => Promise.reject(new Error("D1_ERROR: no such table: boom")) };
            return refused;
          };
        }
        const v = Reflect.get(t, p) as unknown;
        return typeof v === "function" ? v.bind(t) : v;
      },
    });
    const u = await updateCollection(admin(failing), "products", { fields: [title, { name: "sku", type: "text", maxLength: 3 }] });
    expect(u.warnings).toStrictEqual(["The update was saved, but its stored values could not be checked (D1_ERROR: no such table: boom)."]);
    expect(u.fields).toStrictEqual([title, { name: "sku", type: "text", maxLength: 3 }]);
    const saved = await env.DB.prepare("SELECT fields FROM collections WHERE name = 'products'").first<{ fields: string }>();
    expect(JSON.parse(saved!.fields)).toStrictEqual([title, { name: "sku", type: "text", maxLength: 3 }]);
  });

  it("unique turned on with duplicates warns with the totals and the first value's entries", async () => {
    const ids = await seed("products", { name: "sku", type: "text" }, ["B-2", "A-1", "B-2", "C-3", "A-1", "B-2", "", undefined, ""]);
    const u = await updateCollection(admin(), "products", { fields: [title, { name: "sku", type: "text", unique: true }] });
    expect(u.warnings).toStrictEqual([
      `"sku" is now unique, but 2 values are each held by more than one entry (5 entries, trash included), for example "A-1" ` +
      `(${ids[1]}, ${ids[4]}). These entries are refused on their next save until only one holds each value, and export keeps each ` +
      `value only on the oldest entry (listed in dropped).`,
    ]);
  });

  it("unique turned on without duplicates warns nothing; a number value is shown bare", async () => {
    await seed("products", { name: "sku", type: "text" }, ["A-1", "B-2", "", ""]);
    const none = await updateCollection(admin(), "products", { fields: [title, { name: "sku", type: "text", unique: true }] });
    expect(none.warnings).toBeUndefined();
    const ids = await seed("stock", { name: "code", type: "number" }, [7, 3, 7]);
    const u = await updateCollection(admin(), "stock", { fields: [title, { name: "code", type: "number", unique: true }] });
    expect(u.warnings).toStrictEqual([
      `"code" is now unique, but 1 value is held by more than one entry (2 entries, trash included), for example 7 ` +
      `(${ids[0]}, ${ids[2]}). These entries are refused on their next save until only one holds each value, and export keeps each ` +
      `value only on the oldest entry (listed in dropped).`,
    ]);
  });

  it("a unique field whose type changes is checked again: text \"1\" and number 1 are different values", async () => {
    const ids = await seed("stock", { name: "code", type: "text", unique: true }, ["1", "2", "3", "4"]);
    await setRaw(ids[2]!, "$.code", "1");
    await setRaw(ids[3]!, "$.code", "1");
    const u = await updateCollection(admin(), "stock", { fields: [title, { name: "code", type: "number", unique: true }] });
    expect(u.warnings).toStrictEqual([
      misfit("code", 2, "must be a finite number", `${ids[0]}, ${ids[1]}`),
      `"code" is now unique, but 1 value is held by more than one entry (2 entries, trash included), for example 1 ` +
      `(${ids[2]}, ${ids[3]}). These entries are refused on their next save until only one holds each value, and export keeps each ` +
      `value only on the oldest entry (listed in dropped).`,
    ]);
  });
});
