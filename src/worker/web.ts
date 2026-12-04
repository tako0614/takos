// Canonical Workers Web entrypoint and public compatibility facade.
import type { Env } from "./shared/types/index.ts";
import type { ControlPlatform } from "./platform/platform-config.ts";
import { buildWorkersWebPlatform } from "./platform/adapters/workers.ts";
import { createWebWorker as createNeutralWebWorker } from "./web-core.ts";

export { SessionDO } from "./runtime/durable-objects/session.ts";
export { RunNotifierDO } from "./runtime/durable-objects/run-notifier.ts";
export { NotificationNotifierDO } from "./runtime/durable-objects/notification-notifier.ts";
export { RateLimiterDO } from "./runtime/durable-objects/rate-limiter.ts";
export { RoutingDO } from "./runtime/durable-objects/routing.ts";
export { webApp, getWebApp, createWebApp } from "./web-core.ts";

/** Preserve the Workers default for existing Web entrypoint consumers. */
export function createWebWorker(
  buildPlatform: (
    env: Env,
  ) =>
    | ControlPlatform<Env>
    | Promise<ControlPlatform<Env>> = buildWorkersWebPlatform,
) {
  return createNeutralWebWorker(buildPlatform);
}

export const webWorker = createWebWorker();

export default webWorker;
