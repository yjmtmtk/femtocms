import { syncIndexesVia } from "./indexes";

/**
 * Makes the unique and field indexes match the collections' definitions (see indexes.ts). Returns the DDL it ran and the
 * rows its CREATE statements wrote (D1 bills each one).
 */
export async function syncIndexes(db: D1Database): Promise<{ ddl: string[]; rowsWritten: number }> {
  let rowsWritten = 0;
  const ddl = await syncIndexesVia(
    async (sql) => (await db.prepare(sql).all<{ k: string; v: string }>()).results,
    async (ddl) => {
      const results = await db.batch(ddl.map((s) => db.prepare(s)));
      ddl.forEach((s, i) => { if (s.startsWith("CREATE")) rowsWritten += results[i]?.meta.rows_written ?? 0; });
    },
  );
  return { ddl, rowsWritten };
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
