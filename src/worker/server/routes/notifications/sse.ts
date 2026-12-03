import { Hono } from "hono";
import type { Env } from "../../../shared/types/index.ts";
import type { BaseVariables } from "../route-auth.ts";
import { AppError, ErrorCodes } from "@takos/worker-platform-utils/errors";
import { getPlatformServices } from "../../../platform/accessors.ts";
import { createSseResponse, readSseLastEventId } from "../sse-http.ts";

type NotificationSseRouteEnv = { Bindings: Env; Variables: BaseVariables };

/**
 * SSE endpoint for user notifications — alternative to the WebSocket-based
 * DO notifier for Node.js / k8s environments.
 *
 * GET /api/notifications/sse
 */
export function createNotificationSseRouter(): Hono<NotificationSseRouteEnv> {
  const router = new Hono<NotificationSseRouteEnv>();

  router.get("/sse", async (c) => {
    const user = c.get("user");

    // Get SSE notifier from platform services
    const services = getPlatformServices(c);
    const sseNotifier = services.sseNotifier;
    if (!sseNotifier) {
      // SSE not available (running on platform runtime — use WebSocket instead)
      throw new AppError(
        "SSE not available in this environment. Use WebSocket endpoint instead.",
        ErrorCodes.NOT_FOUND,
        404,
      );
    }

    const lastEventId = readSseLastEventId(c.req);

    // Subscribe to the user's notification channel
    const channel = `notifications:${user.id}`;
    const stream = sseNotifier.subscribe(channel, lastEventId);

    return createSseResponse(stream);
  });

  return router;
}
