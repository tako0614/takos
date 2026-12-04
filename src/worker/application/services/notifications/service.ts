import type { Env } from "../../../shared/types/index.ts";
import {
  getDb,
  notifications,
} from "../../../infra/db/index.ts";
import { generateId } from "../../../shared/utils/index.ts";

import { logInfo, logWarn } from "../../../shared/utils/logger.ts";
import { affectedRowCount } from "../../../shared/utils/affected-row-count.ts";
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  isPushSupportedNotificationType,
  type NotificationType,
} from "./notification-models.ts";
import { rethrowNotificationStorageError } from "./notification-storage-error.ts";
import {
  ensureAndGetNotificationPreferences,
  isNotificationsMuted,
} from "./notification-preferences.ts";
import { deliverNotificationToPushers } from "./mobile-push-delivery.ts";
import {
  dispatchNotificationPushOutbox,
  ensureNotificationPushOutbox,
  getNotificationPushOutboxStatus,
  markNotificationPushOutboxDone,
} from "./push-outbox.ts";

export {
  getUnreadCount,
  listNotifications,
  markAllNotificationsRead,
  markNotificationRead,
} from "./notification-inbox.ts";
export type { NotificationDto } from "./notification-inbox.ts";

/**
 * Durable hand-off state for callers that own a domain-event outbox.
 *
 * `queued` means the durable push outbox and notification Queue own the event;
 * `delivered` means the outbox reached a terminal outcome. Only `failed` must
 * remain pending in the caller's domain outbox. `deferred` is reserved for
 * request-context callers whose waitUntil-style callback owns completion.
 */
export type NotificationPushHandoff =
  | "not_requested"
  | "queued"
  | "delivered"
  | "deferred"
  | "failed";

export type CreateNotificationResult = {
  notification_id: string | null;
  push_handoff: NotificationPushHandoff;
};

type NotificationNotifierNamespace = NonNullable<Env["NOTIFICATION_NOTIFIER"]>;
type NotificationNotifierStub = {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
};

export type NotificationServiceEnv = Pick<Env, "DB"> &
  Partial<
    Pick<
      Env,
      | "NOTIFICATION_NOTIFIER"
      | "TAKOS_NOTIFICATION_PUSH_QUEUE"
      | "TAKOS_EGRESS"
      | "TAKOS_NOTIFICATION_PUSH_GATEWAY_URL"
      | "TAKOS_NOTIFICATION_PUSH_GATEWAY_TOKEN"
      | "TAKOS_NOTIFICATION_PUSH_GATEWAY_ALLOWED_HOSTS"
      | "TAKOS_NOTIFICATION_PUSH_ALLOW_INSECURE_LOOPBACK"
      | "TAKOS_NOTIFICATION_PUSH_MAX_ATTEMPTS"
      | "TAKOS_NOTIFICATION_PUSH_TIMEOUT_MS"
    >
  >;

function getNotificationNotifierStub(
  env: NotificationServiceEnv,
  userId: string,
): NotificationNotifierStub | null {
  const namespace: NotificationNotifierNamespace | undefined =
    env.NOTIFICATION_NOTIFIER;
  if (!namespace) return null;
  return namespace.get(namespace.idFromName(userId));
}

async function emitNotificationCreated(
  stub: NotificationNotifierStub,
  notificationId: string,
): Promise<void> {
  const request = new Request("https://internal.do/emit", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      type: "notification.new",
      data: {
        notification_id: notificationId,
      },
    }),
  });
  await stub.fetch(request);
}

export async function createNotification(
  env: NotificationServiceEnv,
  input: {
    userId: string;
    spaceId?: string | null;
    type: NotificationType;
    title: string;
    body?: string | null;
    data?: Record<string, unknown> | null;
  },
  options: {
    readonly deferPushDelivery?: (task: Promise<unknown>) => void;
    /** Stable internal id for idempotent domain-event notification creation. */
    readonly notificationId?: string;
  } = {},
): Promise<CreateNotificationResult> {
  const db = getDb(env.DB);

  const prefs = await ensureAndGetNotificationPreferences(env.DB, input.userId);
  const channelPrefs =
    prefs[input.type] || DEFAULT_NOTIFICATION_PREFERENCES[input.type];
  const wantsInApp = !!channelPrefs.in_app;
  const wantsPush =
    isPushSupportedNotificationType(input.type) && !!channelPrefs.push;
  if (!wantsInApp && !wantsPush) {
    return { notification_id: null, push_handoff: "not_requested" };
  }

  const id = options.notificationId ?? generateId(16);
  const ts = new Date().toISOString();
  const muted = await isNotificationsMuted(env.DB, input.userId);

  const dataStr = JSON.stringify(input.data ?? {});
  const MAX_NOTIFICATION_DATA_SIZE = 10_000;
  if (dataStr.length > MAX_NOTIFICATION_DATA_SIZE) {
    logWarn("Notification data exceeds size limit, truncating payload", {
      module: "notifications",
      ...{
        type: input.type,
        size: dataStr.length,
      },
    });
  }

  let inserted = true;
  try {
    const insert = db.insert(notifications).values({
      id,
      recipientAccountId: input.userId,
      accountId: input.spaceId ?? null,
      type: input.type,
      title: input.title,
      body: input.body ?? null,
      data: dataStr.length <= MAX_NOTIFICATION_DATA_SIZE ? dataStr : "{}",
      createdAt: ts,
      emailStatus: "skipped",
      emailAttempts: 0,
      emailSentAt: null,
      emailError: null,
    });
    if (options.notificationId) {
      const result = await insert.onConflictDoNothing({
        target: notifications.id,
      });
      if (affectedRowCount(result) === 0) {
        // A fixed-id replay may mean the inbox row committed before Queue.send.
        // Re-enqueue the same event id; delivery is intentionally at-least-once.
        inserted = false;
      }
    } else {
      await insert;
    }
  } catch (err) {
    rethrowNotificationStorageError(err, "notifications");
  }

  if (inserted && wantsInApp && !muted && env.NOTIFICATION_NOTIFIER) {
    try {
      const stub = getNotificationNotifierStub(env, input.userId);
      if (stub) {
        await emitNotificationCreated(stub, id);
      }
    } catch (err) {
      logWarn("Failed to emit notification via DO", {
        module: "notifications",
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  let pushHandoff: NotificationPushHandoff = "not_requested";
  if (wantsPush && !muted) {
    // This event-id-only row is the replay authority after the caller's domain
    // transaction is complete. Persist it before Queue or gateway handoff.
    await ensureNotificationPushOutbox(env.DB, id, ts);

    let queued = false;
    if (env.TAKOS_NOTIFICATION_PUSH_QUEUE) {
      try {
        const sent = await dispatchNotificationPushOutbox(env, {
          notificationId: id,
          limit: 1,
        });
        const status =
          sent > 0
            ? "enqueued"
            : await getNotificationPushOutboxStatus(env.DB, id);
        if (status === "dispatching" || status === "enqueued") {
          queued = true;
          pushHandoff = "queued";
          logInfo("Notification pusher delivery queued", {
            module: "notifications",
            notification_id: id,
          });
        } else if (status === "done") {
          queued = true;
          pushHandoff = "delivered";
        }
      } catch (error) {
        logWarn("Failed to queue notification pusher delivery", {
          module: "notifications",
          error_type: error instanceof Error ? error.name : "unknown",
        });
      }
    }

    if (!queued) {
      const deliveryTask = deliverNotificationToPushers(env, {
        userId: input.userId,
        notificationId: id,
        spaceId: input.spaceId,
      })
        .then<NotificationPushHandoff>(async (delivery) => {
          if (
            delivery.retryExhaustedCount > 0 ||
            delivery.permanentFailureCount > 0 ||
            delivery.configurationErrorCount > 0 ||
            delivery.skippedInvalidPusherCount > 0 ||
            delivery.selectionTruncated
          ) {
            logWarn("Notification pusher delivery completed with failures", {
              module: "notifications",
              gateway_batches: delivery.gatewayBatchCount,
              retry_exhausted: delivery.retryExhaustedCount,
              permanent_failures: delivery.permanentFailureCount,
              configuration_errors: delivery.configurationErrorCount,
              skipped_invalid: delivery.skippedInvalidPusherCount,
              selection_truncated: delivery.selectionTruncated,
            });
          }
          if (
            delivery.retryExhaustedCount > 0 ||
            delivery.configurationErrorCount > 0
          ) {
            return "failed";
          }
          await markNotificationPushOutboxDone(env.DB, id);
          return "delivered";
        })
        .catch<NotificationPushHandoff>((error) => {
          logWarn("Notification pusher delivery failed", {
            module: "notifications",
            error_type: error instanceof Error ? error.name : "unknown",
          });
          return "failed";
        });

      if (options.deferPushDelivery) {
        try {
          options.deferPushDelivery(deliveryTask);
          pushHandoff = "deferred";
        } catch (error) {
          logWarn("Failed to defer notification pusher delivery", {
            module: "notifications",
            error_type: error instanceof Error ? error.name : "unknown",
          });
          pushHandoff = await deliveryTask;
        }
      } else {
        pushHandoff = await deliveryTask;
      }
    }
  }

  return { notification_id: id, push_handoff: pushHandoff };
}
