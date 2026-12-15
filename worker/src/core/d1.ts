import { unavailable } from "./errors";

const TRANSIENT = /D1 DB is overloaded|Network connection lost|Requests queued for too long|Too many requests queued/i;
const READ_TRIES = 3;

/** True for the errors D1 documents as momentary (overload, queueing, a lost connection). The thrown error carries no flag, so the message is all there is. */
export function isTransientD1Error(err: unknown): boolean {
  if (!(err instanceof Error)) return TRANSIENT.test(String(err));
  return TRANSIENT.test(err.message) || (err.cause !== undefined && TRANSIENT.test(String(err.cause)));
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
 * `db` with transient D1 errors turned into `unavailable` (503). A pure read is tried again up to 2 times (50-150 ms apart);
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
        if (!isTransientD1Error(err)) throw err;
        if (!reads || attempt >= READ_TRIES) throw unavailable(!wrote);
        await sleep(50 + random() * 100);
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
