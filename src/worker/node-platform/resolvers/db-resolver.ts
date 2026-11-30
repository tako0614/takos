/**
 * Database resolver — selects SQLite/Postgres based on environment.
 */
import path from "node:path";
import { createInMemorySqlDatabase } from "../bindings/sql/in-memory-d1.ts";
import { createResolver } from "./resolver-factory.ts";

export async function resolveDatabase(
  postgresUrl: string | null,
  dataDir: string | null,
  migrationsDir: string,
) {
  return createResolver({
    cloudAdapters: [
      {
        async tryCreate() {
          if (!postgresUrl) return null;
          const { createPostgresSqlDatabase } = await import(
            "../bindings/sql/persistent-d1.ts"
          );
          return createPostgresSqlDatabase(postgresUrl, migrationsDir);
        },
      },
    ],
    async createPersistent(dir) {
      const { createSqliteSqlDatabase } = await import(
        "../bindings/sql/persistent-d1.ts"
      );
      return createSqliteSqlDatabase(
        path.join(dir, "db", "control.sqlite"),
        migrationsDir,
      );
    },
    createInMemory: createInMemorySqlDatabase,
  })(dataDir);
}
