import { and, eq } from "drizzle-orm";
import {
  notificationPushOutbox,
  runNotificationOutbox,
} from "../../../infra/db/index.ts";

type NotificationOutbox = typeof notificationPushOutbox | typeof runNotificationOutbox;

/** Settle only the dispatching attempt recorded for this outbox row. */
export function exactNotificationOutboxClaim(
  outbox: NotificationOutbox,
  id: string,
  claimToken: string,
  claimedAt: string,
) {
  const idColumn = outbox === notificationPushOutbox
    ? notificationPushOutbox.notificationId
    : runNotificationOutbox.id;

  return and(
    eq(idColumn, id),
    eq(outbox.deliveryStatus, "dispatching"),
    eq(outbox.claimToken, claimToken),
    eq(outbox.claimedAt, claimedAt),
  );
}

export function requeueNotificationOutboxClaimValues(error: unknown) {
  return {
    deliveryStatus: "queued" as const,
    claimToken: null,
    claimedAt: null,
    lastError: String(error).slice(0, 2048),
    updatedAt: new Date().toISOString(),
  };
}
