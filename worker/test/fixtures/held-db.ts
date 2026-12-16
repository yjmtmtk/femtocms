import type { Ctx } from "../../src/core/context";

/**
 * A ctx whose first prepared statement with SQL matching `match` waits until `release()` is called, so a test can run
 * another write in between (a concurrent publish, a promotion). `reached` resolves when the held statement is about to
 * run, whether it runs on its own or inside a `batch` (which then waits as a whole). With `after`, the statement (or its
 * batch) runs first and its result is held instead, so the test can write between it and what the code does next. Holds
 * compose: pass one hold's ctx to another.
 */
export function holdWrite(ctx: Ctx, match: RegExp, opts: { after?: boolean } = {}): { ctx: Ctx; reached: Promise<void>; release: () => void } {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let arrive!: () => void;
  const reached = new Promise<void>((r) => { arrive = r; });
  let held = false;
  // Held proxies and the statements they wrap: batch gets the real statements.
  const targets = new WeakMap<object, D1PreparedStatement>();

  const hold = (stmt: D1PreparedStatement): D1PreparedStatement => {
    const proxy = new Proxy(stmt, {
      get(t, p) {
        if (p === "bind") return (...args: unknown[]) => hold(t.bind(...args));
        if (p === "run") {
          return async () => {
            const result = opts.after ? await t.run() : undefined;
            arrive();
            await gate;
            return result ?? t.run();
          };
        }
        const v = Reflect.get(t, p) as unknown;
        return typeof v === "function" ? v.bind(t) : v;
      },
    });
    targets.set(proxy, stmt);
    return proxy;
  };

  const db = new Proxy(ctx.db, {
    get(t, p) {
      if (p === "prepare") {
        return (sql: string) => {
          const stmt = t.prepare(sql);
          if (held || !match.test(sql)) return stmt;
          held = true;
          return hold(stmt);
        };
      }
      if (p === "batch") {
        return async (stmts: D1PreparedStatement[]) => {
          if (!stmts.some((s) => targets.has(s))) return t.batch(stmts);
          const result = opts.after ? await t.batch(stmts.map((s) => targets.get(s) ?? s)) : undefined;
          arrive();
          await gate;
          return result ?? t.batch(stmts.map((s) => targets.get(s) ?? s));
        };
      }
      const v = Reflect.get(t, p) as unknown;
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
  return { ctx: { ...ctx, db }, reached, release };
}

/** A ctx whose first `UPDATE entries` waits until `release()` is called (see holdWrite). */
export const holdEntryUpdate = (ctx: Ctx) => holdWrite(ctx, /^\s*UPDATE entries\b/i);
