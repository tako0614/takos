// Tenant-domain dispatch entrypoint for local-platform and optional WFP backend.
// It is not a separate Takos product worker in the unified deployment.
import {
  createDispatchWorker as createNeutralDispatchWorker,
  type DispatchEnv,
} from "./dispatch-core.ts";
import { buildWorkersDispatchPlatform } from "./platform/adapters/workers.ts";
import type { ControlPlatform } from "./platform/platform-config.ts";

export type { DispatchEnv } from "./dispatch-core.ts";

/** Preserve the Workers default for existing dispatch entrypoint consumers. */
export function createDispatchWorker(
  buildPlatform: (
    env: DispatchEnv,
  ) => ControlPlatform<DispatchEnv> | Promise<ControlPlatform<DispatchEnv>> =
    buildWorkersDispatchPlatform,
) {
  return createNeutralDispatchWorker(buildPlatform);
}

export const dispatchWorker = createDispatchWorker();

export default dispatchWorker;
