import { expect, mock, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { D1TransactionManager } from "../../../../shared/utils/db-transaction.ts";

type Trace = Array<[string, ...unknown[]]>;

class FakePool {
  static latest: FakePool;
  trace: Trace = [];
  clientCount = 0;
  failures = new Map<string, Error>();

  constructor(options: unknown) {
    FakePool.latest = this;
    this.trace.push(["new Pool", options]);
  }

  private failOnce(operation: string) {
    const error = this.failures.get(operation);
    if (!error) return;
    this.failures.delete(operation);
    throw error;
  }

  async query(sql: string, ...bindings: [unknown[]?]) {
    return this.recordQuery("pool", sql, bindings);
  }

  async connect() {
    this.trace.push(["connect"]);
    this.failOnce("connect");
    const client = `client ${++this.clientCount}`;
    return {
      query: async (sql: string, ...bindings: [unknown[]?]) =>
        this.recordQuery(client, sql, bindings),
      release: () => {
        this.trace.push(["release", client]);
      },
    };
  }

  async end() {
    this.trace.push(["end"]);
  }

  private recordQuery(client: string, sql: string, bindings: [unknown[]?]) {
    this.trace.push([client, sql, ...bindings]);
    this.failOnce(sql);
    return { rows: [], fields: [], rowCount: 0, command: "", oid: 0 };
  }
}

// The fake pg module is confined to a fresh Bun process.
if (Bun.env.TAKOS_POSTGRES_TRANSACTION_TEST_CHILD !== "1") {
  test("Postgres transaction lifetime through both public bindings", async () => {
    const child = Bun.spawn([process.execPath, "test", import.meta.path], {
      env: { ...process.env, TAKOS_POSTGRES_TRANSACTION_TEST_CHILD: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    if (code !== 0) throw new Error(`${stdout}\n${stderr}`);
  }, 8_000);
} else {
  mock.module("pg", () => ({ Pool: FakePool }));
  const {
    createPostgresSqlDatabase,
    createSchemaScopedPostgresSqlDatabase,
  } = await import("../persistent-d1.ts");

  async function withDatabase(
    scoped: boolean,
    run: (fixture: {
      db: Awaited<ReturnType<typeof createPostgresSqlDatabase>>;
      pool: FakePool;
      sessionSetup: (client: string) => Trace;
    }) => Promise<void>,
  ) {
    const migrations = await mkdtemp(join(tmpdir(), "takos-fake-postgres-"));
    try {
      const url = "postgresql://fixture.invalid/database";
      const db = scoped
        ? await createSchemaScopedPostgresSqlDatabase(url, "tenant")
        : await createPostgresSqlDatabase(url, migrations);
      const pool = FakePool.latest;
      const sessionSetup = (client: string): Trace =>
        scoped
          ? [[client, 'SET ROLE "tenant"'], [client, 'SET search_path TO "tenant"']]
          : [];
      pool.trace = [];
      pool.clientCount = 0;
      try {
        await run({ db, pool, sessionSetup });
      } finally {
        db.close();
      }
    } finally {
      await rm(migrations, { recursive: true, force: true });
    }
  }

  for (const scoped of [false, true]) {
    const adapter = scoped ? "schema-scoped Postgres" : "Postgres";

    test(`${adapter} preserves transaction routing, admission and nested savepoints`, async () => {
      await withDatabase(scoped, async ({ db, pool, sessionSetup }) => {
        await db.exec("BEGIN IMMEDIATE");
        await db.withSession?.().prepare("SELECT ?").bind(1).run();
        await db.exec("COMMIT");
        expect(pool.trace.splice(0)).toEqual([
          ["connect"], ...sessionSetup("client 1"), ["client 1", "BEGIN", []],
          ["client 1", "SELECT $1", [1]], ["client 1", "COMMIT", []],
          ["release", "client 1"],
        ]);

        const entered = Promise.withResolvers<void>();
        const finish = Promise.withResolvers<void>();
        const explicit = db.withTransaction!(async (tx) => {
          entered.resolve();
          await finish.promise;
          const result = await tx.prepare("SELECT ?").bind(2).run();
          expect(result.meta.served_by).toBe(
            scoped ? "portable-postgres:tenant" : "local-postgres",
          );
          await tx.exec("SELECT 3");
          return "committed";
        });
        const queued = db.exec("SELECT 4");
        await entered.promise;
        try {
          await expect(db.exec("ROLLBACK")).rejects.toThrow(
            "transaction_control_in_explicit_tx: rollback is not allowed through the adapter inside withTransaction(); use the tx binding",
          );
          await db.exec("SELECT 5");
        } finally {
          finish.resolve();
        }
        expect(await explicit).toBe("committed");
        await queued;
        const queuedTrace: Trace = scoped
          ? [
            ["connect"], ...sessionSetup("client 3"),
            ["client 3", "SELECT 4", []], ["release", "client 3"],
          ]
          : [["pool", "SELECT 4", []]];
        expect(pool.trace.splice(0)).toEqual([
          ["connect"], ...sessionSetup("client 2"), ["client 2", "BEGIN"],
          ["client 2", "SELECT 5", []], ["client 2", "SELECT $1", [2]],
          ["client 2", "SELECT 3", []], ["client 2", "COMMIT"],
          ["release", "client 2"],
          ...queuedTrace,
        ]);

        const nested = new D1TransactionManager(db);
        const nestedError = new Error("nested callback failed");
        await nested.runInTransaction(async () => {
          await expect(nested.runInTransaction(async () => {
            throw nestedError;
          })).rejects.toBe(nestedError);
        });
        const client = scoped ? "client 4" : "client 3";
        expect(pool.trace).toEqual([
          ["connect"], ...sessionSetup(client), [client, "BEGIN"],
          [client, "SAVEPOINT sp_1", []], [client, "ROLLBACK TO SAVEPOINT sp_1", []],
          [client, "RELEASE SAVEPOINT sp_1", []], [client, "COMMIT"], ["release", client],
        ]);
      });
    });

    test(`${adapter} releases failed checkouts and distinguishes raw and explicit rollback`, async () => {
      await withDatabase(scoped, async ({ db, pool, sessionSetup }) => {
        const failure = new Error("fixture failure");
        const explicit = () => db.withTransaction!(async () => "committed");
        pool.failures.set("connect", failure);
        await expect(db.exec("BEGIN")).rejects.toBe(failure);
        pool.failures.set("connect", failure);
        await expect(explicit()).rejects.toBe(failure);
        expect(pool.trace.splice(0)).toEqual([["connect"], ["connect"]]);

        const firstQuery = scoped ? 'SET ROLE "tenant"' : "BEGIN";
        pool.failures.set(firstQuery, failure);
        await expect(db.exec("BEGIN")).rejects.toBe(failure);
        pool.failures.set(firstQuery, failure);
        await expect(explicit()).rejects.toBe(failure);
        expect(pool.trace.splice(0)).toEqual([
          ["connect"], scoped ? ["client 1", firstQuery] : ["client 1", firstQuery, []],
          ["release", "client 1"], ["connect"], ["client 2", firstQuery],
          ["client 2", "ROLLBACK"], ["release", "client 2"],
        ]);

        const rollbackFailure = new Error("fixture rollback failure");
        const warnings = mock((entry: string) => JSON.parse(entry));
        const originalWarn = console.warn;
        console.warn = warnings;
        try {
          await db.exec("BEGIN");
          pool.failures.set("COMMIT", failure);
          pool.failures.set("ROLLBACK", rollbackFailure);
          await expect(db.exec("COMMIT")).rejects.toBe(failure);
          pool.failures.set("COMMIT", failure);
          pool.failures.set("ROLLBACK", rollbackFailure);
          await expect(explicit()).rejects.toBe(failure);
        } finally {
          console.warn = originalWarn;
        }
        const prefix = scoped ? "schema-scoped " : "";
        expect(warnings.mock.results.map(({ value }) => [
          value.message,
          value.context,
        ])).toEqual(["transaction", "withTransaction"].map((phase) => [
          `ROLLBACK failed after ${prefix}${phase} error (non-critical)`,
          { module: "persistent-d1", error: "fixture rollback failure" },
        ]));
        expect(pool.trace.splice(0)).toEqual([
          ["connect"], ...sessionSetup("client 3"), ["client 3", "BEGIN", []],
          ["client 3", "COMMIT", []], ["client 3", "ROLLBACK"], ["release", "client 3"],
          ["connect"], ...sessionSetup("client 4"), ["client 4", "BEGIN"],
          ["client 4", "COMMIT"], ["client 4", "ROLLBACK"], ["release", "client 4"],
        ]);

        expect(await explicit()).toBe("committed");
      });
    });
  }
}
