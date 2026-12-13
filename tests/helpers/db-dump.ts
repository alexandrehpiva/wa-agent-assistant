/**
 * Dumps every table of a SQLite database as one string, so a test can look for a value that must not be stored.
 */
import type { SqlDatabase } from "../../src/core/sql.js";

export function dumpDatabase(db: Pick<SqlDatabase, "prepare">): string {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as {
    name: string;
  }[];
  const out: string[] = [];
  for (const { name } of tables) {
    try {
      const rows = db.prepare(`SELECT * FROM "${name}"`).all();
      out.push(
        `${name}: ${JSON.stringify(rows, (_key, value) => (typeof value === "bigint" ? String(value) : value))}`,
      );
    } catch {
      // a virtual table that cannot be read directly: its content tables are dumped on their own
    }
  }
  return out.join("\n");
}
