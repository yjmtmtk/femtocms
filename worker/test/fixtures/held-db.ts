import type { Ctx } from "../../src/core/context";

/**
 * A ctx whose first `UPDATE entries` waits until `release()` is called, so a test can run another write in between
 * (a concurrent publish, unpublish or trash). `reached` resolves when the held UPDATE is about to run.
 */
export function holdEntryUpdate(ctx: Ctx): { ctx: Ctx; reached: Promise<void>; release: () => void } {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let arrive!: () => void;
  const reached = new Promise<void>((r) => { arrive = r; });
  let held = false;

  const hold = (stmt: D1PreparedStatement): D1PreparedStatement => new Proxy(stmt, {
    get(t, p) {
      if (p === "bind") return (...args: unknown[]) => hold(t.bind(...args));
      if (p === "run") {
        return async () => {
          arrive();
          await gate;
          return t.run();
        };
      }
      const v = Reflect.get(t, p) as unknown;
      return typeof v === "function" ? v.bind(t) : v;
    },
  });

  const db = new Proxy(ctx.db, {
    get(t, p) {
      if (p === "prepare") {
        return (sql: string) => {
          const stmt = t.prepare(sql);
          if (held || !/^\s*UPDATE entries\b/i.test(sql)) return stmt;
          held = true;
          return hold(stmt);
        };
      }
      const v = Reflect.get(t, p) as unknown;
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
  return { ctx: { ...ctx, db }, reached, release };
}
