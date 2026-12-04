import { WorkerEntrypoint } from "cloudflare:workers";

import { createTakosWorker } from "./worker-composition.ts";
import { createWorkerRuntime } from "./runtime/worker/index.ts";
import type { WorkerEnv } from "./runtime/worker/env.ts";

export { createTakosWorker };
export { SessionDO } from "./runtime/durable-objects/session.ts";
export { RunNotifierDO } from "./runtime/durable-objects/run-notifier.ts";
export { NotificationNotifierDO } from "./runtime/durable-objects/notification-notifier.ts";
export { RateLimiterDO } from "./runtime/durable-objects/rate-limiter.ts";
export { RoutingDO } from "./runtime/durable-objects/routing.ts";
export {
  ExecutorContainerTier1,
  ExecutorContainerTier2,
  ExecutorContainerTier3,
  TakosAgentExecutorContainer,
} from "./runtime/container-hosts/executor-container.ts";

/**
 * Binding-only HTTP entrypoint for outbound Web/MCP requests.
 *
 * `TAKOS_EGRESS` self-binds specifically to this class. The public/default
 * entrypoint remains the Takos Web/API router, so outbound requests cannot
 * accidentally recurse through or escape via that surface.
 */
export class TakosEgressEntrypoint extends WorkerEntrypoint<WorkerEnv> {
  async fetch(request: Request): Promise<Response> {
    return await createWorkerRuntime().fetch(request, this.env);
  }
}

export default createTakosWorker();
