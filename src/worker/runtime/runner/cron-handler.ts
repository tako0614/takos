// Cron handler: re-enqueue stale running runs whose container crashed.
import type { ScheduledEvent } from "../../shared/types/bindings.ts";
import type { RunnerEnv as Env } from "../../shared/types/index.ts";
import { RUN_QUEUE_MESSAGE_VERSION } from "../../shared/types/index.ts";
import {
  bindScheduledRunRecovery,
  type StaleRun,
} from "./scheduled-run-recovery.ts";

import { logError, logInfo, logWarn } from "../../shared/utils/logger.ts";
import { envGuard, STALE_WORKER_THRESHOLD_MS } from "./runner-constants.ts";
import { resolveRunModel } from "../../application/services/runs/create-thread-run-validation.ts";
import { dispatchTerminalIndexOutbox } from "../../application/services/run-notifier/index-outbox.ts";
import { dispatchRunNotificationOutbox } from "../../application/services/notifications/run-outbox.ts";
import {
  dispatchNotificationPushOutbox,
  NOTIFICATION_PUSH_OUTBOX_STALE_TRANSPORT_MS,
} from "../../application/services/notifications/push-outbox.ts";

/** Injectable deps (model resolution) for deterministic testing. */
export const cronHandlerDeps = {
  resolveRunModel,
};

async function sendRunQueueMessage(env: Env, run: StaleRun): Promise<void> {
  // New Runs persist their resolved model so crash recovery preserves the
  // original provider/audit/billing identity. Resolve the current Workspace
  // default only for rows created before the model column was populated.
  const model =
    run.model ??
    (await cronHandlerDeps.resolveRunModel(
      env.DB,
      run.accountId,
      undefined,
      env,
    ));
  await env.RUN_QUEUE.send({
    version: RUN_QUEUE_MESSAGE_VERSION,
    runId: run.id,
    model,
    timestamp: Date.now(),
    retryCount: 0,
  });
}

export const { reenqueueStaleRunningRuns, reenqueueStaleUnclaimedRuns } =
  bindScheduledRunRecovery(sendRunQueueMessage);

export async function handleScheduled(
  _event: ScheduledEvent,
  env: Env,
): Promise<void> {
  // Validate environment on first invocation (cached).
  const envError = envGuard(env);
  if (envError) {
    return;
  }

  const staleThreshold = new Date(
    Date.now() - STALE_WORKER_THRESHOLD_MS,
  ).toISOString();

  // Terminal commits write search work to index_jobs in the same transaction.
  // The immediate post-commit flush is only a latency optimization; this cron
  // is the durable recovery path for queued rows and crash-left enqueued rows.
  try {
    await dispatchTerminalIndexOutbox(env, { staleBefore: staleThreshold });
  } catch (error) {
    logError("Failed to dispatch terminal index outbox", error, {
      module: "runner_cron",
    });
  }

  // User-visible terminal outcomes use an independent outbox so a temporary
  // inbox/Queue/gateway failure never disappears with the successful Run CAS.
  try {
    await dispatchRunNotificationOutbox(env, { staleBefore: staleThreshold });
  } catch (error) {
    logError("Failed to dispatch Run notification outbox", error, {
      module: "runner_cron",
    });
  }

  // A main Queue DLQ message first commits its event id back to this durable
  // outbox. Replay is bounded here and deliberately waits beyond the Queue's
  // maximum 24-hour Retry-After before recovering ambiguous `dispatching` or
  // `enqueued` rows.
  try {
    const stalePushHandoff = new Date(
      Date.now() - NOTIFICATION_PUSH_OUTBOX_STALE_TRANSPORT_MS,
    ).toISOString();
    await dispatchNotificationPushOutbox(env, {
      staleBefore: stalePushHandoff,
      limit: 50,
    });
  } catch (error) {
    logError("Failed to dispatch notification push outbox", error, {
      module: "runner_cron",
    });
  }

  if (!env.EXECUTOR_HOST) {
    logError(
      "EXECUTOR_HOST binding is missing; stale run recovery is disabled",
      undefined,
      { module: "runner_cron" },
    );
    return;
  }

  await reenqueueStaleRunningRuns(env, staleThreshold);
  await reenqueueStaleUnclaimedRuns(env, staleThreshold);

  // Clean up old tool_operations records (24h retention)
  try {
    const { cleanupStaleOperations } =
      await import("../../application/tools/idempotency.ts");
    const cleaned = await cleanupStaleOperations(env.DB);
    if (cleaned > 0) {
      logInfo(`Cleaned ${cleaned} stale tool_operations records`, {
        module: "runner_cron",
      });
    }
  } catch (cleanupErr) {
    logWarn(`Failed to clean up tool_operations`, {
      module: "runner_cron",
      detail: cleanupErr,
    });
  }
}
