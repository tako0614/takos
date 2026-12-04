import type { SqlDatabaseBinding } from "../../../shared/types/bindings.ts";
import { accounts, getDb, runs } from "../../../infra/db/index.ts";
import { eq } from "drizzle-orm";
import type { RunHierarchyNode, SpaceModelLookup } from "./run-serialization.ts";
import { withDrizzleInvalidArrayBufferFallback } from "./run-store-fallback.ts";

async function getRunHierarchyNodeFallback(
  db: SqlDatabaseBinding,
  runId: string,
): Promise<RunHierarchyNode | null> {
  const row = await db.prepare(`
    SELECT
      id,
      thread_id AS threadId,
      account_id AS accountId,
      parent_run_id AS parentRunId,
      root_thread_id AS rootThreadId,
      root_run_id AS rootRunId
    FROM runs
    WHERE id = ?
    LIMIT 1
  `).bind(runId).first<RunHierarchyNode>();

  if (!row) {
    return null;
  }

  return {
    id: row.id,
    threadId: row.threadId,
    accountId: row.accountId,
    parentRunId: row.parentRunId ?? null,
    rootThreadId: row.rootThreadId ?? null,
    rootRunId: row.rootRunId ?? null,
  };
}

export async function getRunHierarchyNode(
  dbBinding: SqlDatabaseBinding,
  runId: string,
): Promise<RunHierarchyNode | null> {
  const db = getDb(dbBinding);
  return withDrizzleInvalidArrayBufferFallback(
    "parent run lookup",
    async () => {
      const row = await db.select({
        id: runs.id,
        threadId: runs.threadId,
        accountId: runs.accountId,
        parentRunId: runs.parentRunId,
        rootThreadId: runs.rootThreadId,
        rootRunId: runs.rootRunId,
      }).from(runs)
        .where(eq(runs.id, runId))
        .get();
      if (!row) {
        return null;
      }
      return {
        id: row.id,
        threadId: row.threadId,
        accountId: row.accountId,
        parentRunId: row.parentRunId ?? null,
        rootThreadId: row.rootThreadId ?? null,
        rootRunId: row.rootRunId ?? null,
      };
    },
    () => getRunHierarchyNodeFallback(dbBinding, runId),
  );
}

async function getSpaceModelFallback(
  db: SqlDatabaseBinding,
  spaceId: string,
): Promise<SpaceModelLookup | null> {
  const row = await db.prepare(`
    SELECT
      ai_model AS aiModel
    FROM accounts
    WHERE id = ?
    LIMIT 1
  `).bind(spaceId).first<SpaceModelLookup>();

  if (!row) {
    return null;
  }

  return {
    aiModel: row.aiModel ?? null,
  };
}

export async function getSpaceModel(
  dbBinding: SqlDatabaseBinding,
  spaceId: string,
): Promise<SpaceModelLookup | null> {
  const db = getDb(dbBinding);
  return withDrizzleInvalidArrayBufferFallback(
    "space model lookup",
    async () => {
      const row = await db.select({ aiModel: accounts.aiModel })
        .from(accounts)
        .where(eq(accounts.id, spaceId))
        .get();
      if (!row) {
        return null;
      }
      return {
        aiModel: row.aiModel ?? null,
      };
    },
    () => getSpaceModelFallback(dbBinding, spaceId),
  );
}
