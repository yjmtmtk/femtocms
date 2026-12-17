import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { BATCH_RESEND_HINT, batchReads, saveEntries } from "../src/core/batch";
import { createCollection } from "../src/core/collections";
import { createCtx } from "../src/core/context";
import { guardedDb, isTransientD1Error, limitError } from "../src/core/d1";
import { FemtoError } from "../src/core/errors";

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
  it("a read is tried again up to 3 times, the waits doubling from 100-200 ms", async () => {
    const { fake, waits, db } = guarded(3, [0, 1, 0]);
    expect(await db.prepare("SELECT 1 AS n").first()).toEqual({ n: 1 });
    expect(fake.calls).toBe(4);
    expect(waits).toEqual([100, 400, 400]);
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
    expect(fake.calls).toBe(4);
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

  it("a batch of reads is tried again like a read", async () => {
    const { fake, waits, db } = guarded(3, [0, 1, 0]);
    await db.batch([db.prepare("SELECT 1"), db.prepare("SELECT 2").bind()]);
    expect(fake.calls).toBe(4);
    expect(waits).toEqual([100, 400, 400]);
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
    expect(fake.calls).toBe(5); // the write once, the read 4 times
  });

  it("exec counts as a write", async () => {
    const { fake, db } = guarded(10, [0, 0], /^SELECT/);
    await db.exec("DELETE FROM t");
    await expect(db.prepare("SELECT 1").first()).rejects.toMatchObject({ retrySafe: false });
    expect(fake.calls).toBe(5);
  });

  it("other errors pass through unchanged without a retry", async () => {
    const err = new Error("D1_ERROR: UNIQUE constraint failed: entries.slug");
    const db = guardedDb({
      prepare: () => ({ first: async () => { throw err; } }),
    } as unknown as D1Database, { sleep: async () => { throw new Error("must not wait"); } });
    await expect(db.prepare("SELECT 1").first()).rejects.toBe(err);
  });
});

describe("Cloudflare limit errors", () => {
  const QUERIES = "This request needed more D1 queries than one Worker invocation may send: 50 on Workers Free, 1,000 on Workers Paid. A Workers Free limit; Workers Paid raises it. Ask for less at once (a smaller limit or fewer ids) and send it again.";
  const READS = "The Workers Free allowance of 5 million D1 rows read a day is used up, so queries fail until it resets at 00:00 UTC. A Workers Free limit; Workers Paid raises it (rows beyond the included amount are billed).";
  const WRITES = "The Workers Free allowance of 100,000 D1 rows written a day is used up, so queries fail until it resets at 00:00 UTC. A Workers Free limit; Workers Paid raises it (rows beyond the included amount are billed).";
  const SIZE = "The database reached D1's size limit: 500 MB on Workers Free, 10 GB on Workers Paid. A Workers Free limit; Workers Paid raises it.";
  const cases: [string, string, string][] = [
    ["queries", "D1_ERROR: Too many API requests by single worker invocation.", QUERIES],
    ["rows read", "Your account has exceeded D1's free tier daily row read limit. Upgrade to a paid plan.", READS],
    ["rows read (typographic apostrophe)", "Your account has exceeded D1\u2019s free tier daily row read limit.", READS],
    ["rows written", "Your account has exceeded D1's free tier daily row write limit. Upgrade to a paid plan.", WRITES],
    ["rows written (typographic apostrophe)", "Your account has exceeded D1\u2019s free tier daily row write limit.", WRITES],
    ["size", "D1_ERROR: Exceeded maximum DB size.", SIZE],
  ];

  for (const [name, message, hint] of cases) {
    it(`${name}: explained as limit_exceeded (429) with the original message, sent once, never retried`, async () => {
      const fake = { calls: 0 };
      const db = guardedDb({
        prepare: () => ({ first: async () => { fake.calls++; throw new Error(message); } }),
      } as unknown as D1Database, { sleep: async () => { throw new Error("must not wait"); } });
      const err = await db.prepare("SELECT 1").first().then(() => undefined, (e: unknown) => e);
      expect(err).toMatchObject({ code: "limit_exceeded", status: 429, message, hint });
      expect((err as { retrySafe?: boolean }).retrySafe).toBeUndefined();
      expect(fake.calls).toBe(1);
    });
  }

  it("a write and a batch are explained too, and the error text may sit in the cause", async () => {
    const message = "D1_ERROR: Exceeded maximum DB size.";
    const fail = async () => { throw new Error("D1_ERROR: failed", { cause: new Error(message) }); };
    const db = guardedDb({ prepare: () => ({ run: fail }), batch: fail } as unknown as D1Database);
    await expect(db.prepare("INSERT INTO t VALUES (1)").run()).rejects.toMatchObject({ code: "limit_exceeded", status: 429, hint: SIZE });
    await expect(db.batch([])).rejects.toMatchObject({ code: "limit_exceeded", status: 429 });
  });

  it("limitError returns null for anything else, including a transient error and a constraint failure", () => {
    expect(limitError(new Error("D1_ERROR: UNIQUE constraint failed: entries.slug"))).toBeNull();
    expect(limitError(new Error(OVERLOADED))).toBeNull();
    expect(limitError("nope")).toBeNull();
  });

  it("a constraint failure still passes through unchanged", async () => {
    const err = new Error("D1_ERROR: UNIQUE constraint failed: entries.slug");
    const db = guardedDb({ prepare: () => ({ first: async () => { throw err; } }) } as unknown as D1Database);
    await expect(db.prepare("SELECT 1").first()).rejects.toBe(err);
  });
});

describe("batch 503 retrySafe", () => {
  /** env.DB whose batches fail with OVERLOADED from the `from`-th call on. */
  const failingFrom = (from: number, message = OVERLOADED): D1Database => {
    let n = 0;
    return new Proxy(env.DB, {
      get(t, p) {
        if (p === "batch") {
          return (stmts: D1PreparedStatement[]) => (++n >= from ? Promise.reject(new Error(message)) : t.batch(stmts));
        }
        const v = Reflect.get(t, p) as unknown;
        return typeof v === "function" ? v.bind(t) : v;
      },
    });
  };
  const items = [{ slug: "a-1", create: true, data: { title: "A", code: "C-1" } }];

  async function run(from: number, message?: string) {
    const ctx = createCtx(env, "https://cms.test", "admin");
    await createCollection(ctx, { name: "products", fields: [{ name: "title", type: "text" }, { name: "code", type: "text", unique: true }] });
    const reads = await env.DB.batch(batchReads(env.DB, "products", items));
    const db = guardedDb(failingFrom(from, message), { sleep: async () => {} });
    return saveEntries({ ...ctx, db }, "products", items, reads).catch((e: unknown) => e);
  }

  it("a busy check batch is safe to resend; a busy write batch says the batch may be saved", async () => {
    expect(await run(1)).toMatchObject({ code: "unavailable", status: 503, retrySafe: true });
    await env.DB.exec("DELETE FROM collections");
    const w = (await run(2)) as FemtoError;
    expect(w).toMatchObject({ code: "unavailable", retrySafe: false });
    expect(w.hint!.endsWith(BATCH_RESEND_HINT)).toBe(true);
    expect(BATCH_RESEND_HINT).toBe(
      "The batch may have been saved. Sending the same batch again is safe: each item names its entry by id or slug, and items already saved come back unchanged.",
    );
  });

  it("any other failure of the write batch says nothing was saved (D1 undid it), not a bare 500", async () => {
    const w = (await run(2, "D1_ERROR: D1 DB exceeded its CPU time limit and was reset")) as FemtoError;
    expect(w).toBeInstanceOf(FemtoError);
    expect(w).toMatchObject({ code: "payload_too_large", status: 413 });
    expect(w.message).toBe("The batch did not finish in one database batch, so nothing was saved");
    expect(w.hint).toContain("Send fewer items per batch");
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM entries").first<{ n: number }>()).toEqual({ n: 0 });
  });
});
