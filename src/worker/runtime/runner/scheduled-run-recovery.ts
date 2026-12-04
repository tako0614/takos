import type { RunnerEnv as Env } from "../../shared/types/index.ts";
import { getDb, runs } from "../../infra/db/index.ts";
import { and, eq, inArray, isNull, lt, or } from "drizzle-orm";

import { logError, logInfo } from "../../shared/utils/logger.ts";
import { affectedRowCount } from "../../shared/utils/affected-row-count.ts";

export type StaleRun = {
  id: string;
  accountId: string;
  model: string | null;
};

export function bindScheduledRunRecovery(
  sendRunQueueMessage: (env: Env, run: StaleRun) => Promise<void>,
) {
  async function reenqueueStaleRunningRuns(
    env: Env,
    staleThreshold: string,
  ): Promise<void> {
    const db = getDb(env.DB);

    const staleRuns = await db
      .select({ id: runs.id, accountId: runs.accountId, model: runs.model })
      .from(runs)
      .where(
        and(
          eq(runs.status, "running"),
          lt(runs.serviceHeartbeat, staleThreshold),
        ),
      )
      .limit(50)
      .all();

    if (staleRuns.length === 0) return;

    logInfo(`Found ${staleRuns.length} stale running runs, re-enqueuing`, {
      module: "runner_cron",
    });

    for (const run of staleRuns) {
      // Atomically reset status to queued (only if still running and stale)
      const resetResult = await db
        .update(runs)
        .set({
          status: "queued",
          serviceId: null,
          serviceHeartbeat: null,
          completionKey: null,
          completedAt: null,
        })
        .where(
          and(
            eq(runs.id, run.id),
            eq(runs.status, "running"),
            lt(runs.serviceHeartbeat, staleThreshold),
          ),
        );

      if (affectedRowCount(resetResult) > 0) {
        try {
          await sendRunQueueMessage(env, run);
          logInfo(`Re-enqueued stale run ${run.id} (previous worker timed out)`, {
            module: "runner_cron",
          });
        } catch (sendErr) {
          // message queue send failed — revert status back to 'running' so cron retries next cycle (#7)
          logError(
            `Failed to re-enqueue run ${run.id}, reverting to running for retry`,
            sendErr,
            { module: "runner_cron" },
          );
          try {
            await db
              .update(runs)
              .set({
                status: "running",
                serviceHeartbeat: new Date(0).toISOString(), // Keep stale so cron picks it up again
              })
              .where(and(eq(runs.id, run.id), eq(runs.status, "queued")));
          } catch (revertErr) {
            logError(
              `Failed to revert run ${run.id} after queue send failure`,
              revertErr,
              { module: "runner_cron" },
            );
          }
        }
      }
    }
  }

  async function reenqueueStaleUnclaimedRuns(
    env: Env,
    staleThreshold: string,
  ): Promise<void> {
    const db = getDb(env.DB);
    const recoveryHeartbeat = new Date().toISOString();

    const staleRuns = (await db
      .select({
        id: runs.id,
        accountId: runs.accountId,
        status: runs.status,
        model: runs.model,
      })
      .from(runs)
      .where(
        and(
          inArray(runs.status, ["pending", "queued"]),
          isNull(runs.serviceId),
          lt(runs.createdAt, staleThreshold),
          or(
            isNull(runs.serviceHeartbeat),
            lt(runs.serviceHeartbeat, staleThreshold),
          ),
        ),
      )
      .limit(50)
      .all()) as Array<StaleRun & { status: string }>;

    if (staleRuns.length === 0) return;

    logInfo(`Found ${staleRuns.length} stale unclaimed runs, re-enqueuing`, {
      module: "runner_cron",
    });

    for (const run of staleRuns) {
      // A stale pending/queued run can happen if the queue message was lost
      // after DB creation. Duplicate queue messages are safe: queue handling
      // claims only queued, unowned runs and acks everything else.
      const resetResult = await db
        .update(runs)
        .set({
          status: "queued",
          serviceId: null,
          serviceHeartbeat: recoveryHeartbeat,
        })
        .where(
          and(
            eq(runs.id, run.id),
            inArray(runs.status, ["pending", "queued"]),
            isNull(runs.serviceId),
            lt(runs.createdAt, staleThreshold),
            or(
              isNull(runs.serviceHeartbeat),
              lt(runs.serviceHeartbeat, staleThreshold),
            ),
          ),
        );

      if (affectedRowCount(resetResult) > 0) {
        try {
          await sendRunQueueMessage(env, run);
          logInfo(
            `Re-enqueued stale ${run.status} run ${run.id} (queue message missing)`,
            { module: "runner_cron" },
          );
        } catch (sendErr) {
          logError(
            `Failed to re-enqueue stale unclaimed run ${run.id}; will retry next cron`,
            sendErr,
            { module: "runner_cron" },
          );
        }
      }
    }
  }

  return { reenqueueStaleRunningRuns, reenqueueStaleUnclaimedRuns };
}
