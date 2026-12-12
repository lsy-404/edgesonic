import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

export function createDb({ foreignKeys = true } = {}): DatabaseSync {
  const sqlite = new DatabaseSync(":memory:", { enableForeignKeyConstraints: foreignKeys });
  sqlite.exec(readFileSync(new URL("../../worker/migrations/Schema.sql", import.meta.url), "utf8"));
  return sqlite;
}

export function makeD1(sqlite: DatabaseSync): D1Database {
  type Result = { success: true; meta: { changes: number; last_row_id: number } };
  const statements = new WeakMap<object, () => Result>();
  return {
    prepare(query: string) {
      const statement = sqlite.prepare(query);
      let args: unknown[] = [];
      function execute(): Result {
        const result = statement.run(...args);
        return { success: true, meta: { changes: Number(result.changes), last_row_id: Number(result.lastInsertRowid) } };
      }
      const prepared = {
        bind(...bound: unknown[]) {
          args = bound;
          return this;
        },
        async first<T = unknown>(column?: string) {
          const row = statement.get(...args);
          return (column === undefined ? row as T | undefined : row?.[column] as T | undefined) ?? null;
        },
        async all<T = unknown>() {
          return { results: statement.all(...args) as T[], success: true, meta: {} };
        },
        async run() {
          return execute();
        },
      };
      statements.set(prepared, execute);
      return prepared;
    },
    async batch(batch: object[]) {
      sqlite.exec("BEGIN");
      try {
        const output = batch.map((item) => statements.get(item)!());
        sqlite.exec("COMMIT");
        return output;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    },
  } as unknown as D1Database;
}
