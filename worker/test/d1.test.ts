import { describe, expect, it } from "vitest";
import { guardedDb, isTransientD1Error } from "../src/core/d1";

const OVERLOADED = "D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.";

/** A D1Database whose statements (those whose SQL matches `failOn`) fail `failures` times with OVERLOADED, then succeed. */
function fakeDb(failures: number, failOn = /./) {
  const fake = { calls: 0, batched: [] as unknown[][] };
  let left = failures;
  const attempt = async <T>(sql: string, value: T): Promise<T> => {
    fake.calls++;
    if (left > 0 && failOn.test(sql)) { left--; throw new Error(OVERLOADED); }
    return value;
  };
  const statement = (sql: string): D1PreparedStatement => {
    const stmt = {
      sql,
      bind: () => statement(sql),
      first: () => attempt(sql, { n: 1 }),
      all: () => attempt(sql, { results: [{ n: 1 }], success: true, meta: {} }),
      run: () => attempt(sql, { results: [], success: true, meta: {} }),
      raw: () => attempt(sql, [[1]]),
    };
    return stmt as unknown as D1PreparedStatement;
  };
  const db = {
    prepare: statement,
    batch: (stmts: unknown[]) => { fake.batched.push(stmts); return attempt("batch", []); },
    exec: (sql: string) => attempt(sql, { count: 1, duration: 0 }),
  } as unknown as D1Database;
  return { fake, db };
}

function guarded(failures: number, randoms: number[] = [0, 1], failOn = /./) {
  const { fake, db } = fakeDb(failures, failOn);
  const waits: number[] = [];
  const queue = [...randoms];
  const guard = guardedDb(db, { sleep: async (ms) => { waits.push(ms); }, random: () => queue.shift() ?? 0 });
  return { fake, waits, db: guard };
}

describe("isTransientD1Error", () => {
  it("knows the documented transient messages", () => {
    for (const m of [OVERLOADED, "Network connection lost.", "D1_ERROR: Requests queued for too long", "Too many requests queued"]) {
      expect(isTransientD1Error(new Error(m))).toBe(true);
    }
    for (const m of ["D1_ERROR: UNIQUE constraint failed: entries.slug", "secret db password"]) {
      expect(isTransientD1Error(new Error(m))).toBe(false);
    }
  });

  it("also looks at the cause", () => {
    expect(isTransientD1Error(new Error("D1_ERROR: failed", { cause: new Error(OVERLOADED) }))).toBe(true);
  });
});

describe("guardedDb", () => {
  it("a read is tried again up to 2 times with 50-150 ms waits", async () => {
    const { fake, waits, db } = guarded(2);
    expect(await db.prepare("SELECT 1 AS n").first()).toEqual({ n: 1 });
    expect(fake.calls).toBe(3);
    expect(waits).toEqual([50, 150]);
  });

  it("a bound read through all and raw is tried again too", async () => {
    const a = guarded(1);
    expect((await a.db.prepare("SELECT ?").bind(1).all()).results).toEqual([{ n: 1 }]);
    expect(a.fake.calls).toBe(2);
    const r = guarded(1);
    expect(await r.db.prepare("select 1").raw()).toEqual([[1]]);
    expect(r.fake.calls).toBe(2);
  });

  it("a read that keeps failing is unavailable and safe to retry", async () => {
    const { fake, db } = guarded(10);
    await expect(db.prepare("SELECT 1").first()).rejects.toMatchObject({ code: "unavailable", status: 503, retrySafe: true });
    expect(fake.calls).toBe(3);
  });

  it("a write is sent once and is not safe to retry", async () => {
    const { fake, waits, db } = guarded(1);
    await expect(db.prepare("UPDATE entries SET data = '{}'").bind().run()).rejects.toMatchObject({ code: "unavailable", retrySafe: false });
    expect(fake.calls).toBe(1);
    expect(waits).toEqual([]);
  });

  it("a WITH statement counts as a write", async () => {
    const { fake, db } = guarded(1);
    await expect(db.prepare("WITH x AS (SELECT 1) INSERT INTO t SELECT * FROM x").run()).rejects.toMatchObject({ retrySafe: false });
    expect(fake.calls).toBe(1);
  });

  it("a batch with a write is sent once and is not safe to retry", async () => {
    const { fake, db } = guarded(1);
    await expect(db.batch([db.prepare("SELECT 1"), db.prepare("UPDATE entries SET data = '{}'")]))
      .rejects.toMatchObject({ code: "unavailable", retrySafe: false });
    expect(fake.calls).toBe(1);
  });

  it("a batch of reads is tried again", async () => {
    const { fake, db } = guarded(2);
    await db.batch([db.prepare("SELECT 1"), db.prepare("SELECT 2").bind()]);
    expect(fake.calls).toBe(3);
  });

  it("batch hands the real statements to the database", async () => {
    const { fake, db } = guarded(0);
    await db.batch([db.prepare("SELECT 1"), db.prepare("INSERT INTO t VALUES (?)").bind(1)]);
    const sent = fake.batched[0] as { sql: string }[];
    expect(sent.map((s) => s.sql)).toEqual(["SELECT 1", "INSERT INTO t VALUES (?)"]);
  });

  it("a statement the guard did not make counts as a write in a batch", async () => {
    const { fake, db } = guarded(1);
    const foreign = { sql: "SELECT 1" } as unknown as D1PreparedStatement;
    await expect(db.batch([foreign])).rejects.toMatchObject({ retrySafe: false });
    expect(fake.calls).toBe(1);
  });

  it("a read failing after a write was sent is not safe to retry", async () => {
    const { fake, db } = guarded(10, [0, 0], /^SELECT/);
    await db.prepare("INSERT INTO t VALUES (1)").run();
    await expect(db.prepare("SELECT 1").first()).rejects.toMatchObject({ code: "unavailable", retrySafe: false });
    expect(fake.calls).toBe(4); // the write once, the read 3 times
  });

  it("exec counts as a write", async () => {
    const { fake, db } = guarded(10, [0, 0], /^SELECT/);
    await db.exec("DELETE FROM t");
    await expect(db.prepare("SELECT 1").first()).rejects.toMatchObject({ retrySafe: false });
    expect(fake.calls).toBe(4);
  });

  it("other errors pass through unchanged without a retry", async () => {
    const err = new Error("D1_ERROR: UNIQUE constraint failed: entries.slug");
    const db = guardedDb({
      prepare: () => ({ first: async () => { throw err; } }),
    } as unknown as D1Database, { sleep: async () => { throw new Error("must not wait"); } });
    await expect(db.prepare("SELECT 1").first()).rejects.toBe(err);
  });
});
