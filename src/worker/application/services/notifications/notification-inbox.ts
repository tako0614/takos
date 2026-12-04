import { and, count, desc, eq, inArray, isNull, lt, or } from "drizzle-orm";
import { getDb, notifications } from "../../../infra/db/index.ts";
import type { SqlDatabaseBinding } from "../../../shared/types/bindings.ts";
import { safeJsonParseOrDefault } from "../../../shared/utils/index.ts";
import { NOTIFICATION_TYPES } from "./notification-models.ts";
import { ensureAndGetNotificationPreferences } from "./notification-preferences.ts";
import { rethrowNotificationStorageError } from "./notification-storage-error.ts";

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
