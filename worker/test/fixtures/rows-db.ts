export interface StatementStat { sql: string; read: number; written: number }

/**
 * A D1 binding that records what each statement read and wrote: one trip per `batch`, `first`, `all`, `run` or `raw` call,
 * holding one stat per statement (`meta.rows_read` / `meta.rows_written`). Put it under the guarded binding:
 * `{ ...env, DB: rowsDb(env.DB).db }`.
 *
 * `first`, `run` and `raw` run the statement through `all()`, because only a full result carries `meta`, and return what the
 * real call would. Local miniflare counts a temp B-tree sort's rows a second time, so a sorted query reads about twice what
 * real D1 reports.
 */
export function rowsDb(db: D1Database): {
  db: D1Database;
  trips: StatementStat[][];
  total(): { trips: number; statements: number; read: number; written: number };
} {
  const trips: StatementStat[][] = [];
  // Proxies and the statements (and SQL) they wrap: batch gets the real statements.
  const targets = new WeakMap<object, { stmt: D1PreparedStatement; sql: string }>();
  const stat = (sql: string, r: D1Result): StatementStat => ({
    sql: sql.replace(/\s+/g, " ").trim(), read: r.meta.rows_read ?? 0, written: r.meta.rows_written ?? 0,
  });

  const wrap = (stmt: D1PreparedStatement, sql: string): D1PreparedStatement => {
    const proxy = new Proxy(stmt, {
      get(t, p) {
        if (p === "bind") return (...args: unknown[]) => wrap(t.bind(...args), sql);
        if (p === "first") {
          return async (column?: string) => {
            const r = await t.all();
            trips.push([stat(sql, r)]);
            const row = (r.results[0] ?? null) as Record<string, unknown> | null;
            return column === undefined ? row : (row?.[column] ?? null);
          };
        }
        if (p === "all" || p === "run") {
          return async () => {
            const r = await t.all();
            trips.push([stat(sql, r)]);
            return r;
          };
        }
        if (p === "raw") {
          return async (opts?: { columnNames?: boolean }) => {
            const r = await t.all();
            trips.push([stat(sql, r)]);
            const rows = (r.results as Record<string, unknown>[]).map((row) => Object.values(row));
            return opts?.columnNames && rows.length ? [Object.keys(r.results[0] as object), ...rows] : rows;
          };
        }
        const v = Reflect.get(t, p) as unknown;
        return typeof v === "function" ? v.bind(t) : v;
      },
    });
    targets.set(proxy, { stmt, sql });
    return proxy;
  };

  const measured = new Proxy(db, {
    get(t, p) {
      if (p === "prepare") return (sql: string) => wrap(t.prepare(sql), sql);
      if (p === "batch") {
        return async (stmts: D1PreparedStatement[]) => {
          const parts = stmts.map((s) => targets.get(s) ?? { stmt: s, sql: "?" });
          const res = await t.batch(parts.map((x) => x.stmt));
          trips.push(res.map((r, i) => stat(parts[i]!.sql, r)));
          return res;
        };
      }
      const v = Reflect.get(t, p) as unknown;
      return typeof v === "function" ? v.bind(t) : v;
    },
  });

  return {
    db: measured,
    trips,
    total() {
      const all = trips.flat();
      return {
        trips: trips.length, statements: all.length,
        read: all.reduce((n, s) => n + s.read, 0), written: all.reduce((n, s) => n + s.written, 0),
      };
    },
  };
}
