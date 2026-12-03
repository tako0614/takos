/**
 * Cloudflare Durable Object classes for the executor pool.
 * The request and scheduled handlers operate on the container bindings.
 */

import type { DurableObjectStateBinding } from "../../shared/types/bindings.ts";

import { HostContainerRuntime } from "./container-runtime.ts";
import {
  type AgentExecutorControlConfig,
  type AgentExecutorDispatchPayload,
  dispatchAgentExecutorStart,
  EXECUTOR_CAPACITY_STATUS,
  EXECUTOR_SLOT_CAPACITY_ERROR,
  resolveAgentExecutorServiceId,
} from "./executor-dispatch.ts";
import {
  buildAgentExecutorContainerEnvVars,
  buildAgentExecutorProxyConfig,
} from "./executor-proxy-config.ts";

import { constantTimeEqualsString } from "../../shared/utils/constant-time.ts";
import { resolveExecutorTierCapacity } from "./executor-pool.ts";
import {
  AGENT_PROXY_SCOPES,
  type AgentExecutorEnv,
  type ExecutorPoolLoad,
  type ExecutorTier,
  type Env,
  type ProxyTokenInfo,
} from "./executor-utils.ts";

export type { AgentExecutorEnv, ProxyTokenInfo };
export { getRequiredProxyCapability } from "./executor-auth.ts";
export {
  default,
  AgentControlBodyError,
  readBoundedAgentControlJson,
  rejectsLegacySplitFinalization,
  revokeRunProxyTokens,
} from "./executor-host-handler.ts";

export const STALE_PROXY_TOKEN_MS = 15 * 60 * 1000;

/**
 * Read the protocol advertised by a successfully started container image.
 * Missing/invalid fields deliberately remain v1-compatible during a rolling
 * deployment; only the exact v2 contract upgrades the reserved token.
 */
export function runtimeProtocolVersionFromStartResult(result: {
  ok: boolean;
  body: string;
}): 2 | undefined {
  if (!result.ok) return undefined;
  try {
    const payload = JSON.parse(result.body) as Record<string, unknown>;
    return payload.runtimeProtocolVersion === 2 ? 2 : undefined;
  } catch {
    return undefined;
  }
}

/** Upgrade only the random token that received the matching `/start`. */
export function upgradeProxyTokenRuntimeProtocol(
  tokens: Map<string, ProxyTokenInfo>,
  token: string,
  expected: Pick<ProxyTokenInfo, "runId" | "serviceId" | "leaseVersion">,
  version: 2,
): boolean {
  const info = tokens.get(token);
  if (
    !info ||
    !proxyTokenMatchesLease(
      info,
      expected.runId,
      expected.serviceId,
      expected.leaseVersion,
    ) ||
    info.runtimeProtocolVersion === version
  ) {
    return false;
  }
  tokens.set(token, { ...info, runtimeProtocolVersion: version });
  return true;
}

/** The run lease identity that makes a proxy token authoritative. */
export function proxyTokenMatchesLease(
  info: Pick<ProxyTokenInfo, "runId" | "serviceId" | "leaseVersion">,
  runId: string,
  serviceId: string,
  leaseVersion?: number,
): boolean {
  return (
    info.runId === runId &&
    info.serviceId === serviceId &&
    info.leaseVersion === leaseVersion
  );
}

/** Remove every token for a run, returning the number removed. */
export function removeProxyTokensForRun(
  tokens: Map<string, ProxyTokenInfo>,
  runId: string,
): number {
  let removed = 0;
  for (const [token, info] of tokens) {
    if (info.runId !== runId) continue;
    tokens.delete(token);
    removed++;
  }
  return removed;
}

/** Remove tokens whose last verified heartbeat is older than the TTL. */
export function removeStaleProxyTokens(
  tokens: Map<string, ProxyTokenInfo>,
  nowMs = Date.now(),
): number {
  let removed = 0;
  for (const [token, info] of tokens) {
    const lastSeen = info.lastHeartbeatAt ?? info.startedAt;
    if (
      typeof lastSeen !== "number" ||
      !Number.isFinite(lastSeen) ||
      lastSeen > nowMs + 60_000 ||
      nowMs - lastSeen > STALE_PROXY_TOKEN_MS
    ) {
      tokens.delete(token);
      removed++;
    }
  }
  return removed;
}

/** Remove every token for one exact (possibly stale) run lease. */
export function removeProxyTokensForLease(
  tokens: Map<string, ProxyTokenInfo>,
  runId: string,
  serviceId: string,
  leaseVersion?: number,
): number {
  let removed = 0;
  for (const [token, info] of tokens) {
    if (!proxyTokenMatchesLease(info, runId, serviceId, leaseVersion)) {
      continue;
    }
    tokens.delete(token);
    removed++;
  }
  return removed;
}

/**
 * Remove leases older than the newly claimed one without ever deleting a
 * higher-version token. That monotonic guard makes a delayed /dispatch safe:
 * if lease N+1 is claimed while lease N is sweeping the pool, N cannot revoke
 * N+1's token. Equal-version mismatches are invalid and are fenced by the DB
 * check before and after the sweep.
 */
export function removeSupersededProxyTokens(
  tokens: Map<string, ProxyTokenInfo>,
  runId: string,
  serviceId: string,
  leaseVersion?: number,
): number {
  let removed = 0;
  for (const [token, info] of tokens) {
    if (info.runId !== runId) continue;
    if (proxyTokenMatchesLease(info, runId, serviceId, leaseVersion)) continue;

    const isHigherVersion =
      typeof info.leaseVersion === "number" &&
      (typeof leaseVersion !== "number" || info.leaseVersion > leaseVersion);
    if (isHigherVersion) continue;

    tokens.delete(token);
    removed++;
  }
  return removed;
}

// ---------------------------------------------------------------------------
// Durable Objects — Tiered executor containers
//
// Three tiers share the same implementation but run on different runtime
// container instance types (configured in the unified wrangler.toml):
//   Tier 1 (lite):   lightweight, always-on, max ~20 instances
//   Tier 2 (basic):  scale-out, max ~200 instances
//   Tier 3 (custom): max memory (12 GiB), max ~25 instances
//
// Explicit `tier` / `executorTier` dispatch payloads target that tier directly.
// Dispatches without a tier use the managed pool: warm tier 1 first, then tier 3
// spillover when configured and available.
// ---------------------------------------------------------------------------

function createExecutorContainerClass(
  tier: ExecutorTier,
  sleepAfterOverride?: string,
) {
  return class extends HostContainerRuntime<Env> {
    defaultPort = 8080;
    sleepAfter = sleepAfterOverride ?? "5m";
    pingEndpoint = "container/health";

    private cachedTokens: Map<string, ProxyTokenInfo> | null = null;
    /**
     * The Durable Object state binding, retained for blockConcurrencyWhile.
     * The base runtime exposes `ctx` typed only as a storage container, so we
     * keep the full DO state separately to serialize read-modify-write paths.
     */
    private readonly doState: DurableObjectStateBinding<Record<string, never>>;

    constructor(
      ctx: DurableObjectStateBinding<Record<string, never>>,
      env: Env,
    ) {
      super(ctx, env);
      this.doState = ctx;
      this.envVars = {
        ...buildAgentExecutorContainerEnvVars(env),
        EXECUTOR_TIER: String(tier),
        MAX_CONCURRENT_RUNS: String(resolveExecutorTierCapacity(env, tier)),
      };
    }

    private async loadTokenMap(): Promise<Map<string, ProxyTokenInfo>> {
      if (this.cachedTokens) return this.cachedTokens;
      const stored =
        await this.ctx.storage.get<Record<string, ProxyTokenInfo>>(
          "proxyTokens",
        );
      this.cachedTokens = new Map(Object.entries(stored ?? {}));
      return this.cachedTokens;
    }

    private async persistTokenMap(
      tokens: Map<string, ProxyTokenInfo>,
    ): Promise<void> {
      await this.ctx.storage.put("proxyTokens", Object.fromEntries(tokens));
      this.cachedTokens = tokens;
    }

    /** Remove tokens past STALE_PROXY_TOKEN_MS in place; true if any removed. */
    private removeStaleTokens(tokens: Map<string, ProxyTokenInfo>): boolean {
      return removeStaleProxyTokens(tokens) > 0;
    }

    private async pruneStaleTokens(
      tokens: Map<string, ProxyTokenInfo>,
    ): Promise<Map<string, ProxyTokenInfo>> {
      if (this.removeStaleTokens(tokens)) await this.persistTokenMap(tokens);
      return tokens;
    }

    private getContainerId(body?: AgentExecutorDispatchPayload): string {
      return body?.executorContainerId || `tier${tier}-unknown`;
    }

    async getLoad(): Promise<ExecutorPoolLoad> {
      const tokens = await this.pruneStaleTokens(await this.loadTokenMap());
      return {
        tier,
        containerId: this.getContainerId(),
        active: tokens.size,
        capacity: resolveExecutorTierCapacity(this.env, tier),
      };
    }

    async warm(): Promise<ExecutorPoolLoad> {
      await this.startAndWaitForPorts(8080);
      return await this.getLoad();
    }

    async dispatchStart(
      body: AgentExecutorDispatchPayload,
    ): Promise<import("./executor-dispatch.ts").AgentExecutorDispatchResult> {
      const serviceId = resolveAgentExecutorServiceId(body);
      if (!serviceId) {
        return {
          ok: false,
          status: 400,
          body: JSON.stringify({ error: "Missing serviceId or workerId" }),
        };
      }
      const executorContainerId = this.getContainerId(body);
      const controlConfig: AgentExecutorControlConfig =
        buildAgentExecutorProxyConfig(this.env);

      // Serialize the capacity check + token reservation + persist so the
      // "At capacity" guard is authoritative under concurrent dispatches.
      // Without this, two concurrent dispatchStart RPCs to the same container
      // DO could both observe size < capacity and both admit, overshooting
      // MAX_CONCURRENT_RUNS. The token insert itself is the reservation.
      const reserved = await this.doState.blockConcurrencyWhile(async () => {
        // Expired reservations do not consume capacity. Pruning must happen
        // before the size check, not only after a successful heartbeat or on a
        // separate load endpoint, otherwise an idle container can report false
        // exhaustion for up to the lifetime of the Durable Object.
        const tokens = await this.pruneStaleTokens(await this.loadTokenMap());
        const capacity = resolveExecutorTierCapacity(this.env, tier);
        if (tokens.size >= capacity) {
          return { admitted: false as const, active: tokens.size, capacity };
        }
        const now = Date.now();
        tokens.set(controlConfig.controlRpcToken, {
          runId: body.runId,
          serviceId,
          leaseVersion: body.leaseVersion,
          capability: [...AGENT_PROXY_SCOPES],
          executorTier: tier,
          executorContainerId,
          startedAt: now,
          lastHeartbeatAt: now,
        });
        await this.persistTokenMap(tokens);
        return { admitted: true as const };
      });

      if (!reserved.admitted) {
        return {
          ok: false,
          status: EXECUTOR_CAPACITY_STATUS,
          body: JSON.stringify({
            error: EXECUTOR_SLOT_CAPACITY_ERROR,
            tier,
            active: reserved.active,
            capacity: reserved.capacity,
          }),
        };
      }

      try {
        const result = await dispatchAgentExecutorStart(
          {
            startAndWaitForPorts: this.startAndWaitForPorts.bind(this),
            fetch: async (request: Request) => {
              this.renewActivityTimeout();
              const tcpPort = this.container.getTcpPort(8080);
              return await tcpPort.fetch(
                request.url.replace("https:", "http:"),
                request,
              );
            },
          },
          {
            ...body,
            executorTier: tier,
            executorContainerId,
          },
          controlConfig,
        );
        const negotiatedVersion = runtimeProtocolVersionFromStartResult(result);
        if (negotiatedVersion === 2) {
          await this.doState.blockConcurrencyWhile(async () => {
            const tokens = await this.loadTokenMap();
            if (
              upgradeProxyTokenRuntimeProtocol(
                tokens,
                controlConfig.controlRpcToken,
                {
                  runId: body.runId,
                  serviceId,
                  leaseVersion: body.leaseVersion,
                },
                negotiatedVersion,
              )
            ) {
              await this.persistTokenMap(tokens);
            }
          });
        }
        if (!result.ok) {
          await this.revokeProxyToken(controlConfig.controlRpcToken);
        }
        return result;
      } catch (error) {
        await this.revokeProxyToken(controlConfig.controlRpcToken);
        throw error;
      }
    }

    async verifyProxyToken(token: string): Promise<ProxyTokenInfo | null> {
      return await this.doState.blockConcurrencyWhile(async () => {
        // Verification is the authorization boundary, so TTL expiry is
        // enforced here as well as on dispatch/heartbeat maintenance paths.
        const tokens = await this.pruneStaleTokens(await this.loadTokenMap());
        for (const [storedToken, info] of tokens) {
          if (constantTimeEqualsString(token, storedToken)) return info;
        }
        return null;
      });
    }

    async touchProxyToken(token: string): Promise<void> {
      await this.doState.blockConcurrencyWhile(async () => {
        const tokens = await this.loadTokenMap();
        const info = tokens.get(token);
        if (!info) return;
        // The agent runs in the container after /start has already returned.
        // Custom Durable Object RPCs do not renew Container activity
        // automatically, so a healthy background run would otherwise be stopped
        // at sleepAfter (3m on tier 3) despite its control heartbeat. Treat a
        // verified, successful run heartbeat as container activity.
        this.renewActivityTimeout();
        tokens.set(token, { ...info, lastHeartbeatAt: Date.now() });
        // Reap stale tokens on the heartbeat path so GC no longer depends on
        // dispatch traffic. This path already persists, so it adds no extra write.
        this.removeStaleTokens(tokens);
        await this.persistTokenMap(tokens);
      });
    }

    async revokeProxyToken(token: string): Promise<void> {
      await this.doState.blockConcurrencyWhile(async () => {
        const tokens = await this.loadTokenMap();
        if (tokens.delete(token)) await this.persistTokenMap(tokens);
      });
    }

    async revokeProxyTokensForRun(runId: string): Promise<number> {
      return await this.doState.blockConcurrencyWhile(async () => {
        const tokens = await this.loadTokenMap();
        const removed = removeProxyTokensForRun(tokens, runId);
        if (removed > 0) await this.persistTokenMap(tokens);
        return removed;
      });
    }

    async revokeProxyTokensForLease(
      runId: string,
      serviceId: string,
      leaseVersion?: number,
    ): Promise<number> {
      return await this.doState.blockConcurrencyWhile(async () => {
        const tokens = await this.loadTokenMap();
        const removed = removeProxyTokensForLease(
          tokens,
          runId,
          serviceId,
          leaseVersion,
        );
        if (removed > 0) await this.persistTokenMap(tokens);
        return removed;
      });
    }

    async revokeSupersededProxyTokens(
      runId: string,
      serviceId: string,
      leaseVersion?: number,
    ): Promise<number> {
      return await this.doState.blockConcurrencyWhile(async () => {
        const tokens = await this.loadTokenMap();
        const removed = removeSupersededProxyTokens(
          tokens,
          runId,
          serviceId,
          leaseVersion,
        );
        if (removed > 0) await this.persistTokenMap(tokens);
        return removed;
      });
    }

    async revokeProxyTokens(): Promise<void> {
      await this.doState.blockConcurrencyWhile(async () => {
        await this.ctx.storage.delete("proxyTokens");
        this.cachedTokens = new Map();
      });
    }
  };
}

/** Tier 1 — lite instances, always-on, low concurrency */
export const ExecutorContainerTier1 = createExecutorContainerClass(1, "10m");
/**
 * Tier 2 — basic instances. RESERVED / currently unused: the managed pool
 * (`selectExecutorPoolSlot`) routes tier 1 → tier 3 and never selects tier 2,
 * and no caller requests tier 2 via `resolveContainerNamespace`, so this class
 * receives no traffic today. It is kept (not deleted) because removing a Durable
 * Object class requires a wrangler `deleted_classes` migration in the deploy
 * config. To fully remove it: drop the class + the `EXECUTOR_CONTAINER_TIER2`
 * binding + add the `deleted_classes` migration. To put it back in rotation: add
 * tier-2 pool sizing and select it in
 * `selectExecutorPoolSlot`.
 */
export const ExecutorContainerTier2 = createExecutorContainerClass(2, "5m");
/** Tier 3 — large instances, max memory */
export const ExecutorContainerTier3 = createExecutorContainerClass(3, "3m");
/** Stable class name retained because Wrangler Durable Object migrations bind it. */
export const TakosAgentExecutorContainer = ExecutorContainerTier1;
