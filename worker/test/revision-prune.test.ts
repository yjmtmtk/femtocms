import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { Ctx } from "../src/core/context";
import { pruneStatement } from "../src/core/revisions";

// The pruning DELETE runs in every write batch that keeps a revision, so what it reads is paid on every save.
const KEEP = 20;

/** The statement 0.19.2 ran: the reference for which revisions are kept. */
const BEFORE =
  "DELETE FROM entry_revisions WHERE entry_id IN (SELECT value FROM json_each(?)) AND rowid NOT IN (" +
  "SELECT rid FROM (SELECT rowid AS rid, " +
  "ROW_NUMBER() OVER (PARTITION BY entry_id ORDER BY replaced_at DESC, rowid DESC) AS n, " +
  "ROW_NUMBER() OVER (PARTITION BY entry_id, COALESCE(authored_by, '') ORDER BY replaced_at DESC, rowid DESC) AS a " +
  "FROM entry_revisions WHERE entry_id IN (SELECT value FROM json_each(?))) WHERE n <= ? OR a = 1)";
const before = (ids: string[]) => env.DB.prepare(BEFORE).bind(JSON.stringify(ids), JSON.stringify(ids), KEEP);
const now = (ids: string[]) => pruneStatement({ db: env.DB } as Ctx, ids);

interface Rev { id: string; entry: string; author: string | null; at: string }

async function seed(revs: Rev[]): Promise<void> {
  await env.DB.prepare("DELETE FROM entry_revisions").run();
  const insert = (r: Rev) =>
    env.DB.prepare("INSERT INTO entry_revisions (id, entry_id, status, data, authored_by, replaced_at) VALUES (?, ?, 'draft', '{}', ?, ?)")
      .bind(r.id, r.entry, r.author, r.at);
  for (let i = 0; i < revs.length; i += 200) await env.DB.batch(revs.slice(i, i + 200).map(insert));
}
const kept = async () => (await env.DB.prepare("SELECT id FROM entry_revisions ORDER BY id").all<{ id: string }>()).results.map((r) => r.id);

/** What the rule keeps: per entry the newest KEEP (time, then insertion order) plus each author's newest (NULL is one author). */
function model(revs: Rev[], pruned: Set<string>): string[] {
  const out: string[] = [];
  const byEntry = new Map<string, { r: Rev; order: number }[]>();
  revs.forEach((r, order) => byEntry.set(r.entry, [...(byEntry.get(r.entry) ?? []), { r, order }]));
  for (const [entry, list] of byEntry) {
    if (!pruned.has(entry)) {
      out.push(...list.map((x) => x.r.id));
      continue;
    }
    const newest = [...list].sort((a, b) => (a.r.at === b.r.at ? b.order - a.order : a.r.at < b.r.at ? 1 : -1));
    const authors = new Set<string | null>();
    newest.forEach((x, i) => {
      if (i < KEEP || !authors.has(x.r.author)) out.push(x.r.id);
      authors.add(x.r.author);
    });
  }
  return out.sort();
}

/**
 * Entries with 0, 5, 20, 21 and 25 revisions (plus others not pruned). The oldest is by an author who wrote nothing since,
 * the next has no author (NULL); the rest alternate between two authors, two at a time sharing a replaced_at.
 */
function fixed(): Rev[] {
  const revs: Rev[] = [];
  for (const [entry, n] of [["e0", 0], ["e5", 5], ["e20", 20], ["e21", 21], ["e25", 25], ["other", 30]] as const) {
    for (let i = 0; i < n; i++) {
      const author = i === 0 ? "u_old" : i === 1 ? null : i % 2 ? "u_a" : "u_b";
      revs.push({ id: `r_${entry}_${String(i).padStart(2, "0")}`, entry, author, at: new Date(Date.UTC(2026, 0, 1, 0, 0, Math.floor(i / 2))).toISOString() });
    }
  }
  return revs;
}

/** Random entries: up to 35 revisions, five authors and NULL, many ties, inserted out of time order. */
function random(seed: number): Rev[] {
  let s = seed;
  const next = () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648);
  const authors = ["u_a", "u_b", "u_c", "u_d", "u_e", null];
  const revs: Rev[] = [];
  for (let e = 0; e < 12; e++) {
    const n = Math.floor(next() * 36);
    for (let i = 0; i < n; i++) {
      revs.push({
        id: `r_x${e}_${String(i).padStart(2, "0")}`, entry: `x${e}`, author: authors[Math.floor(next() * authors.length)]!,
        at: new Date(Date.UTC(2026, 0, 1, 0, Math.floor(next() * 15))).toISOString(),
      });
    }
  }
  return revs;
}

describe("pruning revisions", () => {
  it("keeps exactly what the 0.19.2 statement kept, one entry at a time and many at once", { timeout: 60_000 }, async () => {
    const fx = fixed();
    for (const ids of [["e0"], ["e5"], ["e20"], ["e21"], ["e25"], ["e0", "e5", "e20", "e21", "e25", "missing"]]) {
      await seed(fx);
      await before(ids).run();
      const reference = await kept();
      await seed(fx);
      await now(ids).run();
      expect(await kept()).toEqual(reference);
      expect(reference).toEqual(model(fx, new Set(ids)));
    }
    for (let seedNo = 1; seedNo <= 6; seedNo++) {
      const revs = random(seedNo);
      const ids = [...new Set(revs.map((r) => r.entry))].filter((_, i) => i % 3 !== 2);
      await seed(revs);
      await before(ids).run();
      const reference = await kept();
      await seed(revs);
      await now(ids).run();
      expect(await kept()).toEqual(reference);
      expect(reference).toEqual(model(revs, new Set(ids)));
    }
  });

  it("an entry at or under 20 revisions costs a few rows; one over reads far fewer than before", async () => {
    // Local miniflare, measured: 0.19.2 read 2 / 56 / 193 / 202 / 241 rows for 0 / 5 / 20 / 21 / 25 revisions (it counts a
    // sort's rows twice), this one 3 / 9 / 24 / 50 / 102 (no sort; the author check on the oldest rows is most of the rest).
    const fx = fixed();
    const bound: Record<string, number> = { e0: 5, e5: 12, e20: 30, e21: 60, e25: 110 };
    for (const [entry, most] of Object.entries(bound)) {
      await seed(fx);
      const old = (await before([entry]).all()).meta.rows_read;
      await seed(fx);
      const read = (await now([entry]).all()).meta.rows_read;
      expect(read, entry).toBeLessThanOrEqual(most);
      if (entry !== "e0") expect(read, entry).toBeLessThan(old / 2);
    }
  });
});
