import { and, eq } from "drizzle-orm";
import { getDb, runEvents } from "../../../infra/db/index.ts";
import type { SqlDatabaseBinding } from "../../../shared/types/bindings.ts";

/** Return the driver's promises directly so the caller owns the await order. */
export function createRunEventPersistence(
  dbBinding: SqlDatabaseBinding,
  runId: string,
  eventKey: string,
) {
  const db = getDb(dbBinding);
  return {
    find() {
      return db
        .select({ id: runEvents.id })
        .from(runEvents)
        .where(and(eq(runEvents.runId, runId), eq(runEvents.eventKey, eventKey)))
        .get();
    },
    insert(event: { type: string; data: string; createdAt: string }) {
      return db
        .insert(runEvents)
        .values({
          runId,
          type: event.type,
          eventKey,
          data: event.data,
          createdAt: event.createdAt,
        })
        .returning({ id: runEvents.id })
        .get();
    },
  };
}
