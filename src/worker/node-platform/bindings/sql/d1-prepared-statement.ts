import type { Client, InStatement } from "@libsql/client";
import type { QueryResult } from "pg";
import type {
  SqlPreparedStatementBinding,
  SqlResultBinding,
} from "../../../shared/types/bindings.ts";
import {
  normalizeArgs,
  normalizePostgresStatement,
  type PostgresRunner,
  queryResultToSqlResult,
  resultSetToSqlResult,
  rowToObject,
  rowToObjectFromRecord,
  toPgRawRows,
} from "./d1-shared.ts";

type RawOptions = { columnNames?: boolean };

function createD1PreparedStatement<Result>(
  execute: () => Promise<Result>,
  rebind: (values: unknown[]) => SqlPreparedStatementBinding,
  projection: {
    first(result: Result, columnName?: string): unknown;
    raw(result: Result, options?: RawOptions): unknown[];
    result<T>(result: Result): SqlResultBinding<T>;
  },
): SqlPreparedStatementBinding {
  const projectResult = projection.result;

  async function raw<T = unknown[]>(options: {
    columnNames: true;
  }): Promise<[string[], ...T[]]>;
  async function raw<T = unknown[]>(options?: {
    columnNames?: false;
  }): Promise<T[]>;
  async function raw<T = unknown[]>(options?: RawOptions) {
    return projection.raw(await execute(), options) as T[] | [string[], ...T[]];
  }

  return {
    bind(...values: unknown[]) {
      return rebind(values);
    },
    async first<T = Record<string, unknown>>(columnName?: string) {
      return projection.first(await execute(), columnName) as T | null;
    },
    async run<T = Record<string, unknown>>() {
      return projectResult<T>(await execute());
    },
    async all<T = Record<string, unknown>>() {
      return projectResult<T>(await execute());
    },
    raw,
  };
}

export function createPreparedStatement(
  client: Client,
  query: string,
  boundArgs: unknown[] = [],
): SqlPreparedStatementBinding {
  return createD1PreparedStatement(
    async () =>
      client.execute(
        { sql: query, args: normalizeArgs(boundArgs) } as InStatement,
      ),
    (values) => createPreparedStatement(client, query, values),
    {
      first(result, columnName) {
        const row = result.rows[0];
        if (!row) return null;
        if (columnName) return (row as Record<string, unknown>)[columnName];
        return rowToObject(row, result.columns);
      },
      raw(result, options) {
        const rows = result.rows.map((row) =>
          result.columns.map((column) => row[column])
        );
        return options?.columnNames ? [result.columns, ...rows] : rows;
      },
      result: resultSetToSqlResult,
    },
  );
}

export function createPostgresPreparedStatement(
  runner: PostgresRunner,
  query: string,
  boundArgs: unknown[] = [],
  servedBy = "local-postgres",
): SqlPreparedStatementBinding {
  return createD1PreparedStatement(
    async () => {
      const normalized = normalizePostgresStatement(query, boundArgs);
      return runner.query(normalized.query, normalized.values);
    },
    (values) =>
      createPostgresPreparedStatement(runner, query, values, servedBy),
    {
      first(result, columnName) {
        const row = result.rows[0] as Record<string, unknown> | undefined;
        if (!row) return null;
        if (columnName) return row[columnName];
        const columns = result.fields.map((field) => field.name);
        return rowToObjectFromRecord(row, columns);
      },
      raw(result, options) {
        if (options?.columnNames) return toPgRawRows(result);
        const columns = result.fields.map((field) => field.name);
        return result.rows.map((row) => columns.map((column) => row[column]));
      },
      result<T>(result: QueryResult<Record<string, unknown>>) {
        return queryResultToSqlResult<T>(result, servedBy);
      },
    },
  );
}

export function createSequentialBatch(
  runStatement: <T = Record<string, unknown>>(
    statement: SqlPreparedStatementBinding,
  ) => Promise<SqlResultBinding<T>>,
): <T = Record<string, unknown>>(
  statements: SqlPreparedStatementBinding[],
) => Promise<SqlResultBinding<T>[]> {
  return async <T = Record<string, unknown>>(
    statements: SqlPreparedStatementBinding[],
  ) => {
    const results: SqlResultBinding<T>[] = [];
    for (const statement of statements) {
      results.push(await runStatement<T>(statement));
    }
    return results;
  };
}
