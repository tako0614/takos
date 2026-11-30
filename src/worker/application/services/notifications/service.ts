import type { SqlDatabaseBinding } from "../../../shared/types/bindings.ts";
import type { Env } from "../../../shared/types/index.ts";
import {
  getDb,
  notifications,
} from "../../../infra/db/index.ts";
import { and, count, desc, eq, inArray, isNull, lt, or } from "drizzle-orm";
import {
  generateId,
  safeJsonParseOrDefault,
} from "../../../shared/utils/index.ts";

import { logInfo, logWarn } from "../../../shared/utils/logger.ts";
import { affectedRowCount } from "../../../shared/utils/affected-row-count.ts";
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  NOTIFICATION_TYPES,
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

export type NotificationDto = {
  id: string;
  user_id: string;
  space_id: string | null;
  type: string;
  title: string;
  body: string | null;
  data: Record<string, unknown>;
  read_at: string | null;
  created_at: string;
};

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

export async function listNotifications(
  dbBinding: SqlDatabaseBinding,
  userId: string,
  opts?: { limit?: number; before?: string | null; beforeId?: string | null },
): Promise<{ notifications: NotificationDto[] }> {
  const db = getDb(dbBinding);
  const limitInput = opts?.limit;
  const limitVal = Number.isFinite(limitInput)
    ? Math.min(Math.max(limitInput as number, 1), 50)
    : 20;

  let before: string | null = null;
  if (opts?.before) {
    const beforeMs = Date.parse(opts.before);
    if (Number.isFinite(beforeMs)) {
      before = new Date(beforeMs).toISOString();
    }
  }

  const beforeId = opts?.beforeId?.trim() || null;

  const prefs = await ensureAndGetNotificationPreferences(dbBinding, userId);
  const enabledTypes = NOTIFICATION_TYPES.filter((t) => prefs[t].in_app);
  if (enabledTypes.length === 0) return { notifications: [] };

  try {
    const conditions = [
      eq(notifications.recipientAccountId, userId),
      inArray(notifications.type, enabledTypes),
    ];
    if (before) {
      // Composite keyset cursor with a stable `id` tiebreaker so notifications
      // sharing a millisecond at a page boundary are not skipped (createdAt is
      // ms-precision and a fan-out can collide). The legacy timestamp-only
      // cursor (no beforeId) keeps the prior `lt(createdAt, before)` behavior.
      conditions.push(
        beforeId
          ? or(
              lt(notifications.createdAt, before),
              and(
                eq(notifications.createdAt, before),
                lt(notifications.id, beforeId),
              ),
            )!
          : lt(notifications.createdAt, before),
      );
    }

    const rows = await db
      .select({
        id: notifications.id,
        recipientAccountId: notifications.recipientAccountId,
        accountId: notifications.accountId,
        type: notifications.type,
        title: notifications.title,
        body: notifications.body,
        data: notifications.data,
        readAt: notifications.readAt,
        createdAt: notifications.createdAt,
      })
      .from(notifications)
      .where(and(...conditions))
      .orderBy(desc(notifications.createdAt), desc(notifications.id))
      .limit(limitVal)
      .all();

    return {
      notifications: rows.map((n) => ({
        id: n.id,
        user_id: n.recipientAccountId,
        space_id: n.accountId ?? null,
        type: n.type,
        title: n.title,
        body: n.body ?? null,
        data: safeJsonParseOrDefault<Record<string, unknown>>(n.data, {}),
        read_at: n.readAt ?? null,
        created_at: n.createdAt,
      })),
    };
  } catch (err) {
    rethrowNotificationStorageError(err, "notifications");
  }
}

export async function getUnreadCount(
  dbBinding: SqlDatabaseBinding,
  userId: string,
): Promise<number> {
  const db = getDb(dbBinding);
  const prefs = await ensureAndGetNotificationPreferences(dbBinding, userId);
  const enabledTypes = NOTIFICATION_TYPES.filter((t) => prefs[t].in_app);
  if (enabledTypes.length === 0) return 0;

  try {
    const result = await db
      .select({ count: count() })
      .from(notifications)
      .where(
        and(
          eq(notifications.recipientAccountId, userId),
          inArray(notifications.type, enabledTypes),
          isNull(notifications.readAt),
        ),
      )
      .get();
    return result?.count ?? 0;
  } catch (err) {
    rethrowNotificationStorageError(err, "notifications");
  }
}

export async function markNotificationRead(
  dbBinding: SqlDatabaseBinding,
  userId: string,
  notificationId: string,
): Promise<{ success: true }> {
  const db = getDb(dbBinding);
  try {
    await db
      .update(notifications)
      .set({ readAt: new Date().toISOString() })
      .where(
        and(
          eq(notifications.id, notificationId),
          eq(notifications.recipientAccountId, userId),
          isNull(notifications.readAt),
        ),
      );
  } catch (err) {
    rethrowNotificationStorageError(err, "notifications");
  }
  return { success: true };
}

export async function markAllNotificationsRead(
  dbBinding: SqlDatabaseBinding,
  userId: string,
): Promise<{ success: true }> {
  const db = getDb(dbBinding);
  try {
    await db
      .update(notifications)
      .set({ readAt: new Date().toISOString() })
      .where(
        and(
          eq(notifications.recipientAccountId, userId),
          isNull(notifications.readAt),
        ),
      );
  } catch (err) {
    rethrowNotificationStorageError(err, "notifications");
  }
  return { success: true };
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
