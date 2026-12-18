import { syncIndexesVia } from "./indexes";

/** An index D1 would not build (the daily write limit, a statement time limit): its name and D1's message. */
export interface IndexFailure { index: string; message: string }

/**
 * Makes the unique and field indexes match the collections' definitions (see indexes.ts). Returns the DDL it ran, the
 * rows its CREATE statements wrote (D1 bills each one), and the indexes D1 would not build. Each statement runs on its
 * own and a refused one never throws: the change that led here is already saved, lists work without the index (only
 * slower), and the next sync tries again. So an index too big for the day never fails an unrelated operation.
 */
export async function syncIndexes(db: D1Database): Promise<{ ddl: string[]; rowsWritten: number; failed: IndexFailure[] }> {
  let rowsWritten = 0;
  const failed: IndexFailure[] = [];
  const ddl = await syncIndexesVia(
    async (sql) => (await db.prepare(sql).all<{ k: string; v: string }>()).results,
    async (ddl) => {
      for (const s of ddl) {
        try {
          const result = await db.prepare(s).run();
          if (s.startsWith("CREATE")) rowsWritten += result.meta?.rows_written ?? 0;
        } catch (err) {
          const index = /INDEX (?:IF (?:NOT )?EXISTS )?(\S+)/.exec(s)?.[1] ?? s;
          failed.push({ index, message: err instanceof Error ? err.message : String(err) });
          console.error(`femtocms: could not ${s.startsWith("CREATE") ? "build" : "drop"} the index ${index}`, err);
        }
      }
    },
  );
  return { ddl, rowsWritten, failed };
}

/** The warnings for indexes a sync could not build or drop. */
export function indexFailureWarnings(failed: IndexFailure[]): string[] {
  return failed.map((f) => {
    // Without a balance index, the balance check and read still run, but over every row of the collection.
    const balance = f.index.startsWith("entries_balance_");
    return `Could not build the index ${f.index} (${f.message}). ` +
      (balance
        ? "The definition is saved. Until the index is built, every balance check of a write, and every balance read, reads " +
          "every row of the collection (on Workers Free, row reads count toward the daily limit). "
        : "The definition is saved and lists still work, without this index. ") +
      "femtocms tries again on the next collection change or upgrade; on Workers Free, a collection too large for the daily " +
      `row writes cannot be indexed: remove its ${balance ? "balance" : "index"}.`;
  });
}

/** Building indexes over many entries costs row writes a Free plan counts: say so when a sync wrote this many or more. */
const COSTLY_ROWS = 1000;

/** The warning for the rows a sync's index DDL wrote, when they are many. */
export function indexingWarnings(rowsWritten: number): string[] {
  if (rowsWritten < COSTLY_ROWS) return [];
  return [
    `Indexing wrote ${rowsWritten.toLocaleString("en-US")} rows to D1 (Workers Free allows 100,000 row writes a day). ` +
    "Each later write of an entry that has an indexed field writes one more row per index.",
  ];
}
