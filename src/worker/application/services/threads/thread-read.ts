import type { SqlDatabaseLike } from "../../../infra/db/index.ts";
import type { Thread, ThreadStatus } from "../../../shared/types/index.ts";
import type { SelectOf } from "../../../shared/types/drizzle-utils.ts";
import { checkSpaceAccess } from "../identity/space-access.ts";
import { getDb, threads } from "../../../infra/db/index.ts";
import { and, desc, eq, ne } from "drizzle-orm";
import { isValidOpaqueId } from "../../../shared/utils/db-guards.ts";

export interface ThreadAccess {
  thread: Thread;
}

export function toThread(t: SelectOf<typeof threads>): Thread {
  return {
    id: t.id,
    space_id: t.accountId,
    title: t.title ?? null,
    locale: t.locale === "ja" || t.locale === "en" ? t.locale : null,
    status: t.status as ThreadStatus,
    summary: t.summary ?? null,
    key_points: t.keyPoints ?? "[]",
    retrieval_index: t.retrievalIndex ?? -1,
    context_window: t.contextWindow ?? 50,
    created_at: t.createdAt,
    updated_at: t.updatedAt,
  };
}

export async function checkThreadAccess(
  dbBinding: SqlDatabaseLike,
  threadId: string,
  userId: string,
): Promise<ThreadAccess | null> {
  if (!isValidOpaqueId(threadId) || !isValidOpaqueId(userId)) {
    return null;
  }

  const db = getDb(dbBinding);
  const row = await db
    .select()
    .from(threads)
    .where(eq(threads.id, threadId))
    .get();

  if (!row) {
    return null;
  }

  const thread = toThread(row);

  const access = await checkSpaceAccess(dbBinding, thread.space_id, userId);
  if (!access) {
    return null;
  }

  return { thread };
}

export async function listThreads(
  dbBinding: SqlDatabaseLike,
  spaceId: string,
  options: { status?: ThreadStatus },
): Promise<Thread[]> {
  const db = getDb(dbBinding);

  const conditions = [eq(threads.accountId, spaceId)];

  if (options.status) {
    conditions.push(eq(threads.status, options.status));
  } else {
    conditions.push(ne(threads.status, "deleted"));
  }

  const results = await db
    .select()
    .from(threads)
    .where(and(...conditions))
    .orderBy(desc(threads.updatedAt))
    .all();

  return results.map(toThread);
}
