/**
 * Splits SQL text into statements for D1's batch API, which takes one statement per prepared query. A statement ends at a
 * `;` outside quotes (`'`, `"` and backticks, with doubled quotes as escapes) and outside `--` and `/* *\/` comments.
 * Comments are dropped, statements trimmed and empty ones left out. It does not understand `BEGIN ... END` trigger bodies:
 * a test keeps the migration files free of triggers.
 */
export function splitSql(sql: string): string[] {
  const statements: string[] = [];
  let current = "";
  const finish = () => {
    const statement = current.trim();
    if (statement) statements.push(statement);
    current = "";
  };
  let i = 0;
  while (i < sql.length) {
    const c = sql[i]!;
    const next = sql[i + 1];
    if (c === "-" && next === "-") {
      const end = sql.indexOf("\n", i);
      i = end === -1 ? sql.length : end; // the newline itself stays, as whitespace
    } else if (c === "/" && next === "*") {
      const end = sql.indexOf("*/", i + 2);
      current += " "; // a comment between two words still separates them
      i = end === -1 ? sql.length : end + 2;
    } else if (c === "'" || c === '"' || c === "`") {
      // A quoted part ends at the next lone quote; a doubled quote is an escaped one and stays inside.
      let end = i + 1;
      for (;;) {
        end = sql.indexOf(c, end);
        if (end === -1 || sql[end + 1] !== c) break;
        end += 2;
      }
      end = end === -1 ? sql.length : end + 1;
      current += sql.slice(i, end);
      i = end;
    } else if (c === ";") {
      finish();
      i++;
    } else {
      current += c;
      i++;
    }
  }
  finish();
  return statements;
}
