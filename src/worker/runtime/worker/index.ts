// Canonical entrypoint for the takos-worker (unified background worker).
// Consolidates: runner + indexer + egress.
//
// fetch  → egress proxy (SSRF-protected outbound HTTP, called via service binding)
// queue  → routes to runner / indexer / notification handlers by queue name
// scheduled → stale run recovery cron
import type { WorkerEnv } from "./env.ts";
import type { ControlPlatform } from "../../platform/platform-config.ts";
import { buildWorkersWorkerPlatform } from "../../platform/adapters/workers.ts";
import { createWorkerRuntime as createNeutralWorkerRuntime } from "./runtime-factory.ts";

/** Preserve the Workers default for existing background Worker consumers. */
export function createWorkerRuntime(
  buildPlatform: (
    env: WorkerEnv,
  ) =>
    | ControlPlatform<WorkerEnv>
    | Promise<ControlPlatform<WorkerEnv>> = buildWorkersWorkerPlatform,
) {
  return createNeutralWorkerRuntime(buildPlatform);
}

export default createWorkerRuntime();
