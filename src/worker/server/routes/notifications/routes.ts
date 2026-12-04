import { Hono } from "hono";
import { z } from "zod";
import type { Context } from "hono";
import {
  parseNotificationPusherDeleteRequest,
  parseNotificationPusherSetRequest,
} from "@takosjp/takosumi-contract/notification-pushers";
import type { Env } from "../../../shared/types/index.ts";
import {
  AppError,
  BadRequestError,
  type BaseVariables,
  InternalError,
} from "../route-auth.ts";
import { parsePagination } from "../../../shared/utils/index.ts";
import { zValidator } from "../zod-validator.ts";
import {
  getUnreadCount,
  listNotifications,
  markAllNotificationsRead,
  markNotificationRead,
} from "../../../application/services/notifications/notification-inbox.ts";
import {
  ensureAndGetNotificationPreferences,
  getNotificationsMutedUntil,
  setNotificationsMutedUntil,
  updateNotificationPreferences,
} from "../../../application/services/notifications/notification-preferences.ts";
import {
  registerNotificationPusher,
  unregisterNotificationPusher,
  validateNotificationPusherDataForStorage,
} from "../../../application/services/notifications/pushers.ts";
import {
  isNotificationPushInsecureLoopbackEnabled,
  validateNotificationPushGatewayUrl,
} from "../../../application/services/notifications/notification-push-gateway-policy.ts";
import {
  isNotificationChannel,
  isNotificationType,
  NOTIFICATION_CHANNELS,
  NOTIFICATION_TYPES,
  PUSH_SUPPORTED_NOTIFICATION_TYPES,
  isPushSupportedNotificationType,
  type NotificationChannel,
  type NotificationType,
} from "../../../application/services/notifications/notification-models.ts";
import { buildSanitizedDOHeaders } from "../../../runtime/durable-objects/do-header-utils.ts";

type NotificationContext = Context<{ Bindings: Env; Variables: BaseVariables }>;

async function readJson(c: {
  readonly req: { readonly json: () => Promise<unknown> };
}): Promise<unknown> {
  try {
    return await c.req.json();
  } catch {
    return undefined;
  }
}

const notificationsWsHandler: (
  c: NotificationContext,
) => Promise<Response> = async (c) => {
  const user = c.get("user");

  if (!c.env.NOTIFICATION_NOTIFIER) {
    throw new InternalError("Notifications WebSocket not configured");
  }

  const upgradeHeader = c.req.header("Upgrade");
  if (!upgradeHeader || upgradeHeader !== "websocket") {
    throw new AppError("Expected WebSocket upgrade", undefined, 426);
  }

  const namespace = c.env.NOTIFICATION_NOTIFIER;
  if (!namespace) {
    throw new InternalError("Notification notifier is not configured");
  }
  const id = namespace.idFromName(user.id);
  const stub = namespace.get(id);

  const headers = buildSanitizedDOHeaders(c.req.raw.headers, {
    "X-WS-Auth-Validated": "true",
    "X-WS-User-Id": user.id,
  });

  return stub.fetch(c.req.raw.url, {
    method: c.req.raw.method,
    headers,
    body: c.req.raw.body ?? undefined,
  });
};

export default new Hono<{ Bindings: Env; Variables: BaseVariables }>()
  // GET /api/notifications
  .get(
    "/notifications",
    zValidator(
      "query",
      z.object({
        limit: z.string().optional(),
        before: z
          .string()
          .refine((v) => !v || Number.isFinite(Date.parse(v)), {
            message: "before must be a valid datetime",
          })
          .optional(),
        // Optional composite-cursor tiebreaker: the id of the last row from the
        // previous page (paired with `before`) so same-millisecond rows at a
        // page boundary are not skipped. Omitting it keeps the legacy
        // timestamp-only behavior.
        before_id: z.string().optional(),
      }),
    ),
    async (c) => {
      const user = c.get("user");
      const validatedQuery = c.req.valid("query");

      const limit = validatedQuery.limit
        ? parsePagination(validatedQuery, { limit: 50, maxLimit: 100 }).limit
        : undefined;
      const before = validatedQuery.before || null;
      const beforeId = validatedQuery.before_id || null;

      const result = await listNotifications(c.env.DB, user.id, {
        limit,
        before,
        beforeId,
      });
      return c.json(result);
    },
  )
  // GET /api/notifications/unread-count
  .get("/notifications/unread-count", async (c) => {
    const user = c.get("user");
    const unreadCount = await getUnreadCount(c.env.DB, user.id);
    return c.json({ unread_count: unreadCount });
  })
  // POST /api/notifications/pushers
  .post("/notifications/pushers", async (c) => {
    const user = c.get("user");
    const parsed = parseNotificationPusherSetRequest(await readJson(c));
    if (!parsed.ok) return c.json(parsed.error, 400);
    if (parsed.value.product && parsed.value.product !== "takos") {
      return c.json(
        {
          code: "BAD_REQUEST",
          error: "product must be takos",
          field: "product",
        },
        400,
      );
    }
    const gateway = validateNotificationPushGatewayUrl(
      parsed.value.gatewayUrl,
      {
        allowedHosts: c.env.TAKOS_NOTIFICATION_PUSH_GATEWAY_ALLOWED_HOSTS,
        allowInsecureLoopback: isNotificationPushInsecureLoopbackEnabled(c.env),
      },
    );
    if (!gateway.ok) {
      return c.json(
        {
          code: "BAD_REQUEST",
          error: gateway.reason,
          field: "pusher.data.url",
        },
        400,
      );
    }
    const dataValidation = validateNotificationPusherDataForStorage(
      parsed.value.pusher,
    );
    if (!dataValidation.ok) {
      return c.json(
        {
          code: "BAD_REQUEST",
          error: dataValidation.reason,
          field: "pusher.data",
        },
        400,
      );
    }

    const pusher = await registerNotificationPusher(c.env.DB, {
      accountId: user.id,
      product: parsed.value.product ?? "takos",
      scope: parsed.value.scope,
      pusher: parsed.value.pusher,
      gatewayUrl: gateway.url,
    });
    return c.json({ pusher });
  })
  // DELETE /api/notifications/pushers
  .delete("/notifications/pushers", async (c) => {
    const user = c.get("user");
    const parsed = parseNotificationPusherDeleteRequest(await readJson(c));
    if (!parsed.ok) return c.json(parsed.error, 400);
    if (parsed.value.product && parsed.value.product !== "takos") {
      return c.json(
        {
          code: "BAD_REQUEST",
          error: "product must be takos",
          field: "product",
        },
        400,
      );
    }

    const result = await unregisterNotificationPusher(c.env.DB, {
      accountId: user.id,
      appId: parsed.value.appId,
      pushkey: parsed.value.pushkey,
    });
    return c.json(result);
  })
  // PATCH /api/notifications/read-all
  .patch("/notifications/read-all", async (c) => {
    const user = c.get("user");
    const result = await markAllNotificationsRead(c.env.DB, user.id);
    return c.json(result);
  })
  // PATCH /api/notifications/:id/read
  .patch("/notifications/:id/read", async (c) => {
    const user = c.get("user");
    const id = c.req.param("id");
    const result = await markNotificationRead(c.env.DB, user.id, id);
    return c.json(result);
  })
  // GET /api/notifications/preferences
  .get("/notifications/preferences", async (c) => {
    const user = c.get("user");
    const prefs = await ensureAndGetNotificationPreferences(c.env.DB, user.id);
    return c.json({
      types: NOTIFICATION_TYPES,
      channels: NOTIFICATION_CHANNELS,
      push_supported_types: PUSH_SUPPORTED_NOTIFICATION_TYPES,
      preferences: prefs,
    });
  })
  // PATCH /api/notifications/preferences
  .patch(
    "/notifications/preferences",
    zValidator(
      "json",
      z.object({
        updates: z.array(
          z.object({
            type: z.string(),
            channel: z.string(),
            enabled: z.boolean(),
          }),
        ),
      }),
    ),
    async (c) => {
      const user = c.get("user");
      const body = c.req.valid("json");

      const updates: Array<{
        type: NotificationType;
        channel: NotificationChannel;
        enabled: boolean;
      }> = [];
      for (const row of body.updates) {
        if (!isNotificationType(row.type)) {
          throw new BadRequestError(`Invalid type: ${String(row.type)}`);
        }
        if (!isNotificationChannel(row.channel)) {
          throw new BadRequestError(`Invalid channel: ${String(row.channel)}`);
        }
        if (
          row.channel === "push" &&
          row.enabled &&
          !isPushSupportedNotificationType(row.type)
        ) {
          throw new BadRequestError(
            `Push notifications are not supported for type: ${row.type}`,
            {
              type: row.type,
              channel: row.channel,
              supported_push_types: PUSH_SUPPORTED_NOTIFICATION_TYPES,
            },
          );
        }
        updates.push({
          type: row.type,
          channel: row.channel,
          enabled: row.enabled,
        });
      }

      const prefs = await updateNotificationPreferences(
        c.env.DB,
        user.id,
        updates,
      );
      return c.json({
        types: NOTIFICATION_TYPES,
        channels: NOTIFICATION_CHANNELS,
        push_supported_types: PUSH_SUPPORTED_NOTIFICATION_TYPES,
        preferences: prefs,
      });
    },
  )
  // GET /api/notifications/settings
  .get("/notifications/settings", async (c) => {
    const user = c.get("user");
    const mutedUntil = await getNotificationsMutedUntil(c.env.DB, user.id);
    return c.json({ muted_until: mutedUntil });
  })
  // PATCH /api/notifications/settings
  .patch(
    "/notifications/settings",
    zValidator(
      "json",
      z.object({
        muted_until: z
          .string()
          .refine((v) => Number.isFinite(Date.parse(v)), {
            message: "muted_until must be a valid datetime",
          })
          .nullable(),
      }),
    ),
    async (c) => {
      const user = c.get("user");
      const body = c.req.valid("json");

      const result = await setNotificationsMutedUntil(
        c.env.DB,
        user.id,
        body.muted_until,
      );
      return c.json(result);
    },
  )
  // GET /api/notifications/ws (WebSocket, user-scoped)
  .get("/notifications/ws", notificationsWsHandler);
