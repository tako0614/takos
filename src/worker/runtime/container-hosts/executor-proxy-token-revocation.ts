import { logError } from "../../shared/utils/logger.ts";
import {
  managedExecutorPoolSlots,
  resolveContainerNamespace,
} from "./executor-pool.ts";
import type {
  Env,
  ExecutorContainerStub,
  ExecutorTier,
} from "./executor-utils.ts";

type ProxyTokenContainerTarget = {
  tier: ExecutorTier;
  containerId: string;
  stub: ExecutorContainerStub;
};

function collectProxyTokenContainerTargets(
  env: Env,
  runId: string,
  additional?: { tier: ExecutorTier; containerId: string },
): ProxyTokenContainerTarget[] {
  const targets = new Map<string, ProxyTokenContainerTarget>();
  const add = (tier: ExecutorTier, containerId: string) => {
    const key = `${tier}:${containerId}`;
    if (targets.has(key)) return;
    targets.set(key, {
      tier,
      containerId,
      stub: resolveContainerNamespace(env, tier).getByName(containerId),
    });
  };

  for (const { tier, containerId } of managedExecutorPoolSlots(env)) {
    add(tier, containerId);
  }

  // Explicit-tier dispatches historically defaulted their container id to the
  // run id. Include those stable names as well as the managed pool. A caller
  // that supplies a custom explicit id is included through `additional`.
  add(1, runId);
  if (env.EXECUTOR_CONTAINER_TIER2) add(2, runId);
  if (env.EXECUTOR_CONTAINER_TIER3) add(3, runId);
  if (additional) add(additional.tier, additional.containerId);
  return [...targets.values()];
}

async function revokeAcrossProxyTokenContainers(
  targets: ProxyTokenContainerTarget[],
  revoke: (stub: ExecutorContainerStub) => Promise<number>,
  operation: string,
  runId: string,
): Promise<number> {
  const settled = await Promise.allSettled(
    targets.map(({ stub }) => revoke(stub)),
  );
  let removed = 0;
  for (let i = 0; i < settled.length; i++) {
    const result = settled[i];
    if (result.status === "fulfilled") {
      removed += result.value;
      continue;
    }
    const target = targets[i];
    logError(`Proxy token ${operation} failed`, result.reason, {
      module: "executor-host",
      runId,
      tier: target.tier,
      executorContainerId: target.containerId,
    });
  }
  return removed;
}

/** Revoke all known proxy credentials after cancellation or terminal status. */
export async function revokeRunProxyTokens(
  env: Env,
  runId: string,
  additional?: { tier: ExecutorTier; containerId: string },
): Promise<number> {
  const targets = collectProxyTokenContainerTargets(env, runId, additional);
  return await revokeAcrossProxyTokenContainers(
    targets,
    async (stub) => (await stub.revokeProxyTokensForRun?.(runId)) ?? 0,
    "run revoke",
    runId,
  );
}

export async function revokeRunLeaseProxyTokens(
  env: Env,
  runId: string,
  serviceId: string,
  leaseVersion: number | undefined,
  additional?: { tier: ExecutorTier; containerId: string },
): Promise<number> {
  const targets = collectProxyTokenContainerTargets(env, runId, additional);
  return await revokeAcrossProxyTokenContainers(
    targets,
    async (stub) =>
      (await stub.revokeProxyTokensForLease?.(
        runId,
        serviceId,
        leaseVersion,
      )) ?? 0,
    "lease revoke",
    runId,
  );
}

export async function revokeSupersededRunProxyTokens(
  env: Env,
  runId: string,
  serviceId: string,
  leaseVersion: number | undefined,
  additional?: { tier: ExecutorTier; containerId: string },
): Promise<number> {
  const targets = collectProxyTokenContainerTargets(env, runId, additional);
  return await revokeAcrossProxyTokenContainers(
    targets,
    async (stub) =>
      (await stub.revokeSupersededProxyTokens?.(
        runId,
        serviceId,
        leaseVersion,
      )) ?? 0,
    "superseded lease revoke",
    runId,
  );
}
