/**
 * A D1 binding that records each round trip: one entry per `batch`, `first`, `all`, `run` or `raw` call, holding the first
 * 40 characters of its (first) SQL. Put it under the guarded binding: `createCtx({ ...env, DB: countingDb(env.DB).db }, …)`.
 */
export function countingDb(db: D1Database): { db: D1Database; calls: string[] } {
  const calls: string[] = [];
  // Counted proxies and the statements (and SQL) they wrap: batch gets the real statements.
  const targets = new WeakMap<object, { stmt: D1PreparedStatement; sql: string }>();
  const record = (sql: string) => calls.push(sql.trim().slice(0, 40));

  const wrap = (stmt: D1PreparedStatement, sql: string): D1PreparedStatement => {
    const proxy = new Proxy(stmt, {
      get(t, p) {
        if (p === "bind") return (...args: unknown[]) => wrap(t.bind(...args), sql);
        const v = Reflect.get(t, p) as unknown;
        if (typeof v !== "function") return v;
        if (p === "first" || p === "all" || p === "run" || p === "raw") {
          return (...args: unknown[]) => { record(sql); return (v as (...a: unknown[]) => unknown).apply(t, args); };
        }
        return v.bind(t);
      },
    });
    targets.set(proxy, { stmt, sql });
    return proxy;
  };

  const counted = new Proxy(db, {
    get(t, p) {
      if (p === "prepare") return (sql: string) => wrap(t.prepare(sql), sql);
      if (p === "batch") {
        return (stmts: D1PreparedStatement[]) => {
          record(targets.get(stmts[0]!)?.sql ?? "?");
          return t.batch(stmts.map((s) => targets.get(s)?.stmt ?? s));
        };
      }
      const v = Reflect.get(t, p) as unknown;
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
  return { db: counted, calls };
}
