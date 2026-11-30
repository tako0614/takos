import { and, eq, inArray } from "drizzle-orm";
import { type Clock, systemClock } from "@takos/worker-platform-utils/clock";

import type { SqlDatabaseBinding } from "../../../shared/types/bindings.ts";
import {
  getDb,
  notificationPreferences,
  notificationSettings,
} from "../../../infra/db/index.ts";
import { logWarn } from "../../../shared/utils/logger.ts";
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  NOTIFICATION_CHANNELS,
  NOTIFICATION_TYPES,
  isPushSupportedNotificationType,
  type NotificationChannel,
  type NotificationPreferenceMatrix,
  type NotificationType,
} from "./notification-models.ts";
import { rethrowNotificationStorageError } from "./notification-storage-error.ts";

export async function getNotificationsMutedUntil(
  dbBinding: SqlDatabaseBinding,
  userId: string,
): Promise<string | null> {
  const db = getDb(dbBinding);
  try {
    const row = await db
      .select({ mutedUntil: notificationSettings.mutedUntil })
      .from(notificationSettings)
      .where(eq(notificationSettings.accountId, userId))
      .get();
    return row?.mutedUntil ?? null;
  } catch (err) {
    rethrowNotificationStorageError(err, "notification_settings");
  }
}

export async function isNotificationsMuted(
  dbBinding: SqlDatabaseBinding,
  userId: string,
  clock: Clock = systemClock,
): Promise<boolean> {
  const mutedUntil = await getNotificationsMutedUntil(dbBinding, userId);
  if (!mutedUntil) return false;
  const untilMs = Date.parse(mutedUntil);
  if (!Number.isFinite(untilMs)) return false;
  return untilMs > clock.now();
}

export async function setNotificationsMutedUntil(
  dbBinding: SqlDatabaseBinding,
  userId: string,
  mutedUntil: string | null,
): Promise<{ muted_until: string | null }> {
  const db = getDb(dbBinding);
  const ts = new Date().toISOString();
  const mutedValue = mutedUntil ? new Date(mutedUntil).toISOString() : null;
  try {
    const row = await db
      .select({ mutedUntil: notificationSettings.mutedUntil })
      .from(notificationSettings)
      .where(eq(notificationSettings.accountId, userId))
      .get();
    if (row) {
      const updated = await db
        .update(notificationSettings)
        .set({ mutedUntil: mutedValue, updatedAt: ts })
        .where(eq(notificationSettings.accountId, userId))
        .returning({ mutedUntil: notificationSettings.mutedUntil })
        .get();
      return { muted_until: updated?.mutedUntil ?? null };
    } else {
      try {
        const created = await db
          .insert(notificationSettings)
          .values({
            accountId: userId,
            mutedUntil: mutedValue,
            createdAt: ts,
            updatedAt: ts,
          })
          .returning({ mutedUntil: notificationSettings.mutedUntil })
          .get();
        return { muted_until: created?.mutedUntil ?? null };
      } catch {
        const updated = await db
          .update(notificationSettings)
          .set({ mutedUntil: mutedValue, updatedAt: ts })
          .where(eq(notificationSettings.accountId, userId))
          .returning({ mutedUntil: notificationSettings.mutedUntil })
          .get();
        return { muted_until: updated?.mutedUntil ?? null };
      }
    }
  } catch (err) {
    rethrowNotificationStorageError(err, "notification_settings");
  }
}

function emptyMatrix(): NotificationPreferenceMatrix {
  const matrix = {} as NotificationPreferenceMatrix;
  for (const t of NOTIFICATION_TYPES) {
    matrix[t] = { in_app: false, email: false, push: false };
  }
  return matrix;
}

async function ensureNotificationPreferences(
  dbBinding: SqlDatabaseBinding,
  userId: string,
): Promise<void> {
  const db = getDb(dbBinding);
  const ts = new Date().toISOString();
  try {
    const existing = await db
      .select({
        type: notificationPreferences.type,
        channel: notificationPreferences.channel,
        enabled: notificationPreferences.enabled,
      })
      .from(notificationPreferences)
      .where(eq(notificationPreferences.accountId, userId))
      .all();
    const unsupportedEnabledPushTypes = existing
      .filter(
        (row) =>
          row.channel === "push" &&
          row.enabled &&
          !isPushSupportedNotificationType(row.type),
      )
      .map((row) => row.type);
    if (unsupportedEnabledPushTypes.length > 0) {
      await db
        .update(notificationPreferences)
        .set({ enabled: false, updatedAt: ts })
        .where(
          and(
            eq(notificationPreferences.accountId, userId),
            eq(notificationPreferences.channel, "push"),
            inArray(notificationPreferences.type, unsupportedEnabledPushTypes),
          ),
        );
    }
    const existingSet = new Set(existing.map((r) => `${r.type}:${r.channel}`));
    const toCreate: Array<{
      accountId: string;
      type: string;
      channel: string;
      enabled: boolean;
      createdAt: string;
      updatedAt: string;
    }> = [];

    for (const type of NOTIFICATION_TYPES) {
      for (const channel of NOTIFICATION_CHANNELS) {
        const key = `${type}:${channel}`;
        if (existingSet.has(key)) continue;
        const enabled = DEFAULT_NOTIFICATION_PREFERENCES[type][channel];
        toCreate.push({
          accountId: userId,
          type,
          channel,
          enabled,
          createdAt: ts,
          updatedAt: ts,
        });
      }
    }

    if (toCreate.length > 0) {
      try {
        await db.insert(notificationPreferences).values(toCreate);
      } catch (err) {
        // Possible race; re-query on next read.
        logWarn("Failed to create default preferences", {
          module: "notifications",
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  } catch (err) {
    rethrowNotificationStorageError(err, "notification_preferences");
  }
}

export async function ensureAndGetNotificationPreferences(
  dbBinding: SqlDatabaseBinding,
  userId: string,
): Promise<NotificationPreferenceMatrix> {
  await ensureNotificationPreferences(dbBinding, userId);
  const db = getDb(dbBinding);
  try {
    const rows = await db
      .select({
        type: notificationPreferences.type,
        channel: notificationPreferences.channel,
        enabled: notificationPreferences.enabled,
      })
      .from(notificationPreferences)
      .where(eq(notificationPreferences.accountId, userId))
      .all();
    const matrix: NotificationPreferenceMatrix = emptyMatrix();
    const seen = new Set<string>();
    for (const row of rows) {
      const type = row.type as NotificationType;
      const channel = row.channel as NotificationChannel;
      if (!(type in matrix)) continue;
      if (!NOTIFICATION_CHANNELS.includes(channel)) continue;
      matrix[type][channel] =
        channel === "push" && !isPushSupportedNotificationType(type)
          ? false
          : row.enabled;
      seen.add(`${type}:${channel}`);
    }
    // Apply defaults for missing combos (avoid "false" being treated as default)
    for (const type of NOTIFICATION_TYPES) {
      for (const channel of NOTIFICATION_CHANNELS) {
        const key = `${type}:${channel}`;
        if (!seen.has(key)) {
          matrix[type][channel] =
            DEFAULT_NOTIFICATION_PREFERENCES[type][channel];
        }
      }
      if (!isPushSupportedNotificationType(type)) {
        matrix[type].push = false;
      }
    }
    return matrix;
  } catch (err) {
    rethrowNotificationStorageError(err, "notification_preferences");
  }
}

export async function updateNotificationPreferences(
  dbBinding: SqlDatabaseBinding,
  userId: string,
  updates: Array<{
    type: NotificationType;
    channel: NotificationChannel;
    enabled: boolean;
  }>,
): Promise<NotificationPreferenceMatrix> {
  const db = getDb(dbBinding);
  const ts = new Date().toISOString();
  try {
    // 1. Batch-fetch all existing preferences for this user
    const existingRows = await db
      .select({
        type: notificationPreferences.type,
        channel: notificationPreferences.channel,
      })
      .from(notificationPreferences)
      .where(eq(notificationPreferences.accountId, userId))
      .all();
    const existingSet = new Set(
      existingRows.map((r) => `${r.type}:${r.channel}`),
    );

    // 2. Partition updates into creates vs updates
    const toCreate: Array<{
      accountId: string;
      type: string;
      channel: string;
      enabled: boolean;
      createdAt: string;
      updatedAt: string;
    }> = [];
    const toUpdate: Array<{
      type: NotificationType;
      channel: NotificationChannel;
      enabled: boolean;
    }> = [];

    for (const u of updates) {
      const enabled =
        u.channel === "push" && !isPushSupportedNotificationType(u.type)
          ? false
          : !!u.enabled;
      const key = `${u.type}:${u.channel}`;
      if (existingSet.has(key)) {
        toUpdate.push({ ...u, enabled });
      } else {
        toCreate.push({
          accountId: userId,
          type: u.type,
          channel: u.channel,
          enabled,
          createdAt: ts,
          updatedAt: ts,
        });
      }
    }

    // 3. Batch-create new preferences in one query
    if (toCreate.length > 0) {
      await db.insert(notificationPreferences).values(toCreate);
    }

    // 4. Update existing preferences sequentially (SQL store does not support transactions)
    for (const u of toUpdate) {
      await db
        .update(notificationPreferences)
        .set({ enabled: !!u.enabled, updatedAt: ts })
        .where(
          and(
            eq(notificationPreferences.accountId, userId),
            eq(notificationPreferences.type, u.type),
            eq(notificationPreferences.channel, u.channel),
          ),
        );
    }
  } catch (err) {
    rethrowNotificationStorageError(err, "notification_preferences");
  }
  return ensureAndGetNotificationPreferences(dbBinding, userId);
}
