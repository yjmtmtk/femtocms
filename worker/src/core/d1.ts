import { FemtoError, unavailable } from "./errors";

/** The text of a D1 error: its message and its cause (D1 puts the SQLite error in either), for matching a marker or a constraint. */
export const d1ErrorText = (e: Error): string => `${e.message} ${String((e as { cause?: unknown }).cause ?? "")}`;

/** Whether `e` is a UNIQUE constraint failure (in its message or its cause). */
export const isUniqueViolation = (e: unknown): boolean => e instanceof Error && /UNIQUE constraint failed/i.test(d1ErrorText(e));

const TRANSIENT = /D1 DB is overloaded|Network connection lost|Requests queued for too long|Too many requests queued/i;
const READ_TRIES = 4;

/** True for the errors D1 documents as momentary (overload, queueing, a lost connection). The thrown error carries no flag, so the message is all there is. */
export function isTransientD1Error(err: unknown): boolean {
  if (!(err instanceof Error)) return TRANSIENT.test(String(err));
  return TRANSIENT.test(err.message) || (err.cause !== undefined && TRANSIENT.test(String(err.cause)));
}

// Cloudflare's own limit errors (not momentary: a retry cannot help). The texts are matched loosely (`.` for the apostrophe,
// which Cloudflare may write either way), on the message and on the cause like the transient list.
const LIMITS: { pattern: RegExp; hint: string }[] = [
  {
    pattern: /Too many API requests by single worker invocation/i,
    hint: "This request needed more D1 queries than one Worker invocation may send: 50 on Workers Free, 1,000 on Workers Paid. " +
      "A Workers Free limit; Workers Paid raises it. Ask for less at once (a smaller limit or fewer ids) and send it again.",
  },
  {
    pattern: /exceeded D1.s free tier daily row read limit/i,
    hint: "The Workers Free allowance of 5 million D1 rows read a day is used up, so queries fail until it resets at 00:00 UTC. " +
      "A Workers Free limit; Workers Paid raises it (rows beyond the included amount are billed).",
  },
  {
    pattern: /exceeded D1.s free tier daily row write limit/i,
    hint: "The Workers Free allowance of 100,000 D1 rows written a day is used up, so queries fail until it resets at 00:00 UTC. " +
      "A Workers Free limit; Workers Paid raises it (rows beyond the included amount are billed).",
  },
  {
    pattern: /Exceeded maximum DB size/i,
    hint: "The database reached D1's size limit: 500 MB on Workers Free, 10 GB on Workers Paid. A Workers Free limit; Workers Paid raises it.",
  },
];

/** A 429 `limit_exceeded` (the original message, a hint naming both plans) for a Cloudflare limit error, or null for any other error. */
export function limitError(err: unknown): FemtoError | null {
  const message = err instanceof Error ? err.message : String(err);
  const texts = err instanceof Error && err.cause !== undefined ? [message, String(err.cause)] : [message];
  const found = LIMITS.find((l) => texts.some((t) => l.pattern.test(t)));
  return found ? new FemtoError("limit_exceeded", message, { hint: found.hint }) : null;
}

export interface GuardOptions {
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

const defaultSleep = (ms: number): Promise<void> => {
  const scheduler = (globalThis as { scheduler?: { wait?: (ms: number) => Promise<void> } }).scheduler;
  return scheduler?.wait ? scheduler.wait(ms) : new Promise((resolve) => setTimeout(resolve, ms));
};

const isRead = (sql: string): boolean => /^\s*SELECT\b/i.test(sql);

/**
 * `db` with transient D1 errors turned into `unavailable` (503) and Cloudflare limit errors into `limit_exceeded` (429, never retried). A pure read is tried again up to 3 times, 100–800 ms apart (about 1.4 s at most);
 * anything that writes is sent once. `retrySafe` on the error is true only if this guard never sent a write, so the caller
 * knows whether sending the same request again can do harm. One guard keeps one `wrote` flag: make one per request.
 */
export function guardedDb(db: D1Database, opts: GuardOptions = {}): D1Database {
  const sleep = opts.sleep ?? defaultSleep;
  const random = opts.random ?? Math.random;
  let wrote = false;

  async function guard<T>(reads: boolean, send: () => Promise<T>): Promise<T> {
    if (!reads) wrote = true;
    for (let attempt = 1; ; attempt++) {
      try {
        return await send();
      } catch (err) {
        if (!isTransientD1Error(err)) throw limitError(err) ?? err;
        if (!reads || attempt >= READ_TRIES) throw unavailable(!wrote);
        await sleep(100 * 2 ** (attempt - 1) * (1 + random()));
      }
    }
  }

  // Each guarded statement and the statement (and SQL) behind it, so `batch` can send the real ones.
  const inner = new WeakMap<object, { stmt: D1PreparedStatement; sql: string }>();

  const wrap = (stmt: D1PreparedStatement, sql: string): D1PreparedStatement => {
    const reads = isRead(sql);
    const guarded = {
      bind: (...values: unknown[]) => wrap(stmt.bind(...values), sql),
      first: (...args: unknown[]) => guard(reads, () => (stmt.first as (...a: unknown[]) => Promise<unknown>)(...args)),
      all: () => guard(reads, () => stmt.all()),
      run: () => guard(reads, () => stmt.run()),
      raw: (...args: unknown[]) => guard(reads, () => (stmt.raw as (...a: unknown[]) => Promise<unknown>)(...args)),
    } as unknown as D1PreparedStatement;
    inner.set(guarded, { stmt, sql });
    return guarded;
  };

  return new Proxy(db, {
    get(target, prop) {
      if (prop === "prepare") return (sql: string) => wrap(target.prepare(sql), sql);
      if (prop === "batch") {
        return (stmts: D1PreparedStatement[]) => {
          const parts = stmts.map((s) => inner.get(s));
          // A statement this guard did not make has unknown SQL: count it as a write.
          const reads = parts.every((p) => p !== undefined && isRead(p.sql));
          return guard(reads, () => target.batch(stmts.map((s, i) => parts[i]?.stmt ?? s)));
        };
      }
      if (prop === "exec") return (sql: string) => { wrote = true; return target.exec(sql); };
      const v = Reflect.get(target, prop) as unknown;
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}
