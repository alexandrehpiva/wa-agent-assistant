/**
 * Contract of the project's SQLite databases: the synchronous subset of `node:sqlite` that the code uses.
 * `DatabaseSync` from `node:sqlite` satisfies these interfaces without an adapter; the encrypted driver
 * (`store/db-driver.ts`) implements them on top of SQLite3 Multiple Ciphers. Types only: no code runs here.
 */
import type { SQLInputValue, SQLOutputValue } from "node:sqlite";

export type SqlInputValue = SQLInputValue;
export type SqlOutputValue = SQLOutputValue;
export type SqlNamedParameters = Record<string, SqlInputValue>;
export type SqlRow = Record<string, SqlOutputValue>;

export interface SqlRunResult {
  changes: number | bigint;
  lastInsertRowid: number | bigint;
}

/** Prepared statement: same contract as `StatementSync` from `node:sqlite` for what the project uses. */
export interface SqlStatement {
  run(...params: (SqlInputValue | SqlNamedParameters)[]): SqlRunResult;
  get(...params: (SqlInputValue | SqlNamedParameters)[]): SqlRow | undefined;
  all(...params: (SqlInputValue | SqlNamedParameters)[]): SqlRow[];
}

/** Open connection. */
export interface SqlDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqlStatement;
  close(): void;
  readonly isOpen: boolean;
  readonly isTransaction: boolean;
}
