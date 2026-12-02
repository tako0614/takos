import { DEFAULT_EXECUTOR_POOL_CAPACITY } from "./executor-capacity.ts";
import type {
  AgentExecutorEnv,
  ContainerNamespace,
  ExecutorPoolConfig,
  ExecutorTier,
} from "./executor-utils.ts";

/**
 * Resolve the ContainerNamespace for a given executor tier.
 * Falls back to EXECUTOR_CONTAINER (tier 1) when the tier-specific binding is not configured.
 */
export function resolveContainerNamespace(
  env: AgentExecutorEnv,
  tier: ExecutorTier,
): ContainerNamespace {
  if (tier === 3 && env.EXECUTOR_CONTAINER_TIER3) {
    return env.EXECUTOR_CONTAINER_TIER3;
  }
  if (tier === 2 && env.EXECUTOR_CONTAINER_TIER2) {
    return env.EXECUTOR_CONTAINER_TIER2;
  }
  return env.EXECUTOR_CONTAINER;
}

export function poolSlotId(env: AgentExecutorEnv, tier: ExecutorTier, index: number): string {
  const suffix = normalizePoolRevision(env.EXECUTOR_POOL_REVISION);
  const base =
    tier === 1 ? `tier1-warm-${index}` : `tier${tier}-scale-${index}`;
  return suffix ? `${base}-${suffix}` : base;
}

function normalizePoolRevision(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const revision = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return revision || null;
}

/**
 * Parse executor tier from dispatch payload or proxy header.
 * Defaults to tier 1 if not specified.
 */
export function parseExecutorTier(value: unknown): ExecutorTier {
  const n =
    typeof value === "number"
      ? value
      : typeof value === "string"
        ? parseInt(value, 10)
        : NaN;
  if (n === 2 || n === 3) return n;
  return 1;
}

function parsePositiveInteger(
  value: unknown,
  fallback: number,
  options: { min?: number; max?: number } = {},
): number {
  const parsed =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim().length > 0
        ? Number(value)
        : NaN;
  if (!Number.isFinite(parsed)) return fallback;
  const integer = Math.floor(parsed);
  const min = options.min ?? 1;
  const max = options.max ?? Number.MAX_SAFE_INTEGER;
  return Math.min(Math.max(integer, min), max);
}

export function getExecutorPoolConfig(
  env: Pick<
    AgentExecutorEnv,
    | "EXECUTOR_TIER1_WARM_POOL_SIZE"
    | "EXECUTOR_TIER1_MAX_CONCURRENT_RUNS"
    | "EXECUTOR_TIER3_POOL_SIZE"
    | "EXECUTOR_TIER3_MAX_CONCURRENT_RUNS"
  >,
): ExecutorPoolConfig {
  return {
    tier1WarmPoolSize: parsePositiveInteger(
      env.EXECUTOR_TIER1_WARM_POOL_SIZE,
      DEFAULT_EXECUTOR_POOL_CAPACITY.tier1WarmPoolSize,
      { min: 1, max: 100 },
    ),
    tier1MaxConcurrentRuns: parsePositiveInteger(
      env.EXECUTOR_TIER1_MAX_CONCURRENT_RUNS,
      DEFAULT_EXECUTOR_POOL_CAPACITY.tier1MaxConcurrentRuns,
      { min: 1, max: 100 },
    ),
    tier3PoolSize: parsePositiveInteger(
      env.EXECUTOR_TIER3_POOL_SIZE,
      DEFAULT_EXECUTOR_POOL_CAPACITY.tier3PoolSize,
      {
        min: 1,
        max: 500,
      },
    ),
    tier3MaxConcurrentRuns: parsePositiveInteger(
      env.EXECUTOR_TIER3_MAX_CONCURRENT_RUNS,
      DEFAULT_EXECUTOR_POOL_CAPACITY.tier3MaxConcurrentRuns,
      { min: 1, max: 500 },
    ),
  };
}

export function resolveExecutorTierCapacity(
  env: AgentExecutorEnv,
  tier: ExecutorTier,
): number {
  const config = getExecutorPoolConfig(env);
  if (tier === 3) return config.tier3MaxConcurrentRuns;
  if (tier === 1) return config.tier1MaxConcurrentRuns;
  return 1;
}

/** Addresses the managed pool in tier order. Tier 2 is explicit-dispatch only. */
export function* managedExecutorPoolSlots(
  env: AgentExecutorEnv,
): Generator<{ tier: 1 | 3; containerId: string }> {
  const config = getExecutorPoolConfig(env);
  for (let index = 0; index < config.tier1WarmPoolSize; index++) {
    yield { tier: 1, containerId: poolSlotId(env, 1, index) };
  }
  if (env.EXECUTOR_CONTAINER_TIER3) {
    for (let index = 0; index < config.tier3PoolSize; index++) {
      yield { tier: 3, containerId: poolSlotId(env, 3, index) };
    }
  }
}
