/**
 * Dispatches agent requests and control RPCs through executor bindings.
 */

import type {
  PlatformHandler,
  PlatformScheduledEvent,
} from "../../shared/types/bindings.ts";
import type { Env as WorkerEnv } from "../../shared/types/index.ts";
import {
  createEnvGuard,
  validateExecutorHostEnv,
} from "../../shared/utils/validate-env.ts";
import { logError } from "../../shared/utils/logger.ts";
import {
  errorJsonResponse,
  jsonResponse,
} from "../../shared/utils/http-response.ts";
import { dispatchControlRpc } from "../executor-proxy-api.ts";
import {
  type AgentExecutorDispatchPayload,
  forwardAgentExecutorDispatch,
  resolveAgentExecutorServiceId,
  withExecutorContainerReceipt,
} from "./executor-dispatch.ts";
import {
  err,
  getExecutorPoolConfig,
  getProxyUsageSnapshot,
  isAgentControlRpcPath,
  isControlRpcPath,
  parseExecutorTier,
  recordProxyUsage,
  resolveContainerNamespace,
  resolveExecutorTierCapacity,
  unauthorized,
  type Env,
  type ExecutorContainerStub,
  type ExecutorPoolLoad,
  type ExecutorTier,
  type ProxyTokenInfo,
} from "./executor-utils.ts";
import {
  claimsMatchRequestBody,
  isProxyRequestAuthorized,
} from "./executor-auth.ts";
import {
  assertRunExecutionAccess,
  ensureRunLease,
} from "./executor-run-state.ts";

const DEFAULT_AGENT_CONTROL_BODY_BYTES = 2 * 1024 * 1024;
const AGENT_CONTROL_BODY_LIMITS: Readonly<Record<string, number>> = {
  "/api/internal/v1/agent-control/run-event": 128 * 1024,
  "/api/internal/v1/agent-control/tool-execute": 512 * 1024,
  "/api/internal/v1/agent-control/complete-run": 10 * 1024 * 1024,
  "/api/internal/v1/agent-control/engine-checkpoint-save": 17 * 1024 * 1024,
};

export class AgentControlBodyError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 413,
  ) {
    super(message);
  }
}

/** Read a control body without letting chunked requests bypass endpoint caps. */
export async function readBoundedAgentControlJson(
  request: Request,
  maxBytes: number,
): Promise<Record<string, unknown>> {
  const contentLength = Number(request.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new AgentControlBodyError("Control RPC body is too large", 413);
  }
  if (!request.body) {
    throw new AgentControlBodyError("Invalid control RPC JSON", 400);
  }
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let text = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new AgentControlBodyError("Control RPC body is too large", 413);
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
  } finally {
    reader.releaseLock();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new AgentControlBodyError("Invalid control RPC JSON", 400);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new AgentControlBodyError(
      "Control RPC body must be a JSON object",
      400,
    );
  }
  return parsed as Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Main fetch handler
// ---------------------------------------------------------------------------

// Cached environment validation guard.
const envGuard = createEnvGuard(validateExecutorHostEnv);

function poolSlotId(env: Env, tier: ExecutorTier, index: number): string {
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

function dispatchPayloadWithContainerControl(
  env: Env,
  body: AgentExecutorDispatchPayload,
): AgentExecutorDispatchPayload {
  const controlRpcBaseUrl = env.TAKOS_AGENT_CONTROL_RPC_BASE_URL?.trim();
  const startToken = env.TAKOS_AGENT_START_TOKEN?.trim();
  return {
    ...body,
    ...(controlRpcBaseUrl ? { controlRpcBaseUrl } : {}),
    ...(startToken ? { startToken } : {}),
  };
}

async function readPoolLoad(
  env: Env,
  tier: ExecutorTier,
  containerId: string,
): Promise<{
  stub: ExecutorContainerStub;
  load: ExecutorPoolLoad;
}> {
  const ns = resolveContainerNamespace(env, tier);
  const stub = ns.getByName(containerId);
  const load = stub.getLoad
    ? await stub.getLoad()
    : {
        tier,
        containerId,
        active: 0,
        capacity: resolveExecutorTierCapacity(env, tier),
      };
  return {
    stub,
    load: {
      ...load,
      tier,
      containerId,
      capacity: load.capacity || resolveExecutorTierCapacity(env, tier),
    },
  };
}

async function collectExecutorPoolLoads(env: Env): Promise<ExecutorPoolLoad[]> {
  const config = getExecutorPoolConfig(env);
  const targets: Array<{ tier: ExecutorTier; containerId: string }> = [];
  for (let i = 0; i < config.tier1WarmPoolSize; i++) {
    targets.push({ tier: 1, containerId: poolSlotId(env, 1, i) });
  }
  if (env.EXECUTOR_CONTAINER_TIER3) {
    for (let i = 0; i < config.tier3PoolSize; i++) {
      targets.push({ tier: 3, containerId: poolSlotId(env, 3, i) });
    }
  }
  return await Promise.all(
    targets.map(
      async ({ tier, containerId }) =>
        (await readPoolLoad(env, tier, containerId)).load,
    ),
  );
}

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
  const config = getExecutorPoolConfig(env);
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

  for (let i = 0; i < config.tier1WarmPoolSize; i++) {
    add(1, poolSlotId(env, 1, i));
  }
  if (env.EXECUTOR_CONTAINER_TIER3) {
    for (let i = 0; i < config.tier3PoolSize; i++) {
      add(3, poolSlotId(env, 3, i));
    }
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

async function revokeRunLeaseProxyTokens(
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

async function revokeSupersededRunProxyTokens(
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

async function selectExecutorPoolSlot(env: Env): Promise<{
  tier: ExecutorTier;
  containerId: string;
  stub: ExecutorContainerStub;
} | null> {
  const config = getExecutorPoolConfig(env);
  const tier1 = await Promise.all(
    Array.from({ length: config.tier1WarmPoolSize }, (_, index) => {
      const containerId = poolSlotId(env, 1, index);
      return readPoolLoad(env, 1, containerId);
    }),
  );
  const availableTier1 = tier1
    .filter(({ load }) => load.active < load.capacity)
    .sort(
      (left, right) =>
        left.load.active - right.load.active ||
        left.load.containerId.localeCompare(right.load.containerId),
    )[0];
  if (availableTier1) {
    return {
      tier: 1,
      containerId: availableTier1.load.containerId,
      stub: availableTier1.stub,
    };
  }

  // Tier 2 is intentionally skipped: it has no pool sizing and receives no
  // managed traffic (reserved tier — see ExecutorContainerTier2). The pool
  // scales tier 1 → tier 3 only.
  if (!env.EXECUTOR_CONTAINER_TIER3) return null;

  const best = (
    await Promise.all(
      Array.from({ length: config.tier3PoolSize }, (_, index) => {
        const containerId = poolSlotId(env, 3, index);
        return readPoolLoad(env, 3, containerId);
      }),
    )
  )
    .filter(({ load }) => load.active < load.capacity)
    .sort(
      (left, right) =>
        left.load.active - right.load.active ||
        left.load.containerId.localeCompare(right.load.containerId),
    )[0];

  if (!best) return null;
  return {
    tier: 3,
    containerId: best.load.containerId,
    stub: best.stub,
  };
}

async function warmTier1Pool(env: Env): Promise<ExecutorPoolLoad[]> {
  const config = getExecutorPoolConfig(env);
  return await Promise.all(
    Array.from({ length: config.tier1WarmPoolSize }, async (_, index) => {
      const containerId = poolSlotId(env, 1, index);
      const { stub } = await readPoolLoad(env, 1, containerId);
      const load = stub.warm
        ? await stub.warm()
        : (await readPoolLoad(env, 1, containerId)).load;
      return { ...load, tier: 1 as const, containerId };
    }),
  );
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    // Validate environment on first request (cached).
    const envError = envGuard(env);
    if (envError) {
      return errorJsonResponse("Configuration Error", 503, {
        message:
          "Executor host is misconfigured. Please contact administrator.",
      });
    }

    const url = new URL(request.url);
    const path = url.pathname;

    if (path === "/health" && request.method === "GET") {
      return jsonResponse({ status: "ok", service: "takos-executor-host" });
    }

    if (path === "/internal/proxy-usage" && request.method === "GET") {
      // `scope: "isolate"` — these counts are per-Workers-isolate and reset on
      // cold start; they are NOT a service-wide aggregate (see executor-utils).
      return jsonResponse({
        status: "ok",
        service: "takos-executor-host",
        scope: "isolate",
        counts: getProxyUsageSnapshot(),
      });
    }

    if (path === "/internal/executor-pool" && request.method === "GET") {
      return jsonResponse({
        status: "ok",
        service: "takos-executor-host",
        pools: await collectExecutorPoolLoads(env),
      });
    }

    // /dispatch — called by takos-worker via service binding (same CF account).
    // Service binding provides implicit authentication; no JWT required.
    if (path === "/dispatch" && request.method === "POST") {
      const body = (await request.json()) as AgentExecutorDispatchPayload & {
        tier?: unknown;
      };
      const leaseBody = body as unknown as Record<string, unknown>;
      const { runId } = body;

      if (!runId) {
        return errorJsonResponse("Missing runId", 400);
      }
      const serviceId = resolveAgentExecutorServiceId(body);
      if (!serviceId) {
        return errorJsonResponse("Missing serviceId or workerId", 400);
      }

      const explicitTarget =
        body.tier !== undefined || body.executorTier !== undefined
          ? {
              tier: parseExecutorTier(body.executorTier ?? body.tier),
              containerId: body.executorContainerId || runId,
            }
          : undefined;

      // A delayed dispatch must never mint authority for a lease that has
      // already been replaced or cancelled. Validate before touching tokens,
      // sweep only older monotonic lease versions, then validate again so a
      // lease transition during the cross-DO sweep cannot start stale work.
      const leaseError = await ensureRunLease(env, runId, leaseBody);
      if (leaseError) return leaseError;
      await revokeSupersededRunProxyTokens(
        env,
        runId,
        serviceId,
        body.leaseVersion,
        explicitTarget,
      );
      const leaseRecheck = await ensureRunLease(env, runId, leaseBody);
      if (leaseRecheck) return leaseRecheck;

      if (explicitTarget) {
        const { tier, containerId } = explicitTarget;
        const ns = resolveContainerNamespace(env, tier);
        const stub = ns.getByName(containerId);
        const response = await forwardAgentExecutorDispatch(
          stub,
          dispatchPayloadWithContainerControl(env, {
            ...body,
            executorTier: tier,
            executorContainerId: containerId,
          }),
        );
        return response.ok
          ? withExecutorContainerReceipt(response, containerId)
          : response;
      }

      const selected = await selectExecutorPoolSlot(env);
      if (!selected) {
        return errorJsonResponse("No executor capacity available", 503);
      }
      const response = await forwardAgentExecutorDispatch(
        selected.stub,
        dispatchPayloadWithContainerControl(env, {
          ...body,
          executorTier: selected.tier,
          executorContainerId: selected.containerId,
        }),
      );
      return response.ok
        ? withExecutorContainerReceipt(response, selected.containerId)
        : response;
    }

    if (path.startsWith("/proxy/")) {
      return unauthorized();
    }

    // Control RPC paths are called by executor/container with per-run tokens.
    if (isAgentControlRpcPath(path)) {
      const runId = request.headers.get("X-Takos-Run-Id");
      const authHeader = request.headers.get("Authorization");
      const token = authHeader?.startsWith("Bearer ")
        ? authHeader.slice(7).trim() || null
        : null;
      const tier = parseExecutorTier(
        request.headers.get("X-Takos-Executor-Tier"),
      );
      const executorContainerId = request.headers.get(
        "X-Takos-Executor-Container-Id",
      );
      if (!runId || !token) {
        return unauthorized();
      }

      // Verify token via DO RPC (DO stores the random tokens generated at dispatch)
      const ns = resolveContainerNamespace(env, tier);
      const stub = ns.getByName(executorContainerId || runId);
      const tokenInfo = await stub.verifyProxyToken(token);
      if (!tokenInfo) {
        return unauthorized();
      }

      // Build claims-equivalent object for existing validation logic. The
      // capability may be a scope array or a single concrete scope; normalize to
      // a flat scope list for the claims view.
      const claims: Record<string, unknown> = {
        run_id: tokenInfo.runId,
        service_id: tokenInfo.serviceId,
        worker_id: tokenInfo.serviceId,
        proxy_capabilities: Array.isArray(tokenInfo.capability)
          ? tokenInfo.capability
          : [tokenInfo.capability],
      };

      if (request.method !== "POST" && request.method !== "GET") {
        return err("Method not allowed", 405);
      }

      let body: Record<string, unknown>;
      try {
        body =
          request.method === "POST"
            ? await readBoundedAgentControlJson(
                request,
                AGENT_CONTROL_BODY_LIMITS[path] ??
                  DEFAULT_AGENT_CONTROL_BODY_BYTES,
              )
            : Object.fromEntries(url.searchParams.entries());
      } catch (error) {
        if (error instanceof AgentControlBodyError) {
          return err(error.message, error.status);
        }
        return err("Invalid control RPC JSON", 400);
      }

      // Fail closed: bind the request target to the verified proxy token rather
      // than trusting caller-supplied ids. The container holds only this token,
      // so the run/service it was issued for is authoritative. Overwriting (not
      // merely comparing) closes the historical hole where a body that simply
      // omitted runId/serviceId bypassed the per-run scoping — e.g. add-message
      // sends only threadId, so without this it could be steered at any thread.
      body.runId = tokenInfo.runId;
      body.serviceId = tokenInfo.serviceId;
      if (typeof tokenInfo.leaseVersion === "number") {
        body.leaseVersion = tokenInfo.leaseVersion;
      } else {
        // Never preserve a caller-supplied lease version when an older stored
        // token has no version metadata. serviceId still fences that legacy
        // token, while an attacker cannot claim a newer version in the body.
        delete body.leaseVersion;
      }
      if (typeof body.workerId === "string") {
        body.workerId = tokenInfo.serviceId;
      }
      if (!claimsMatchRequestBody(claims, body)) {
        return unauthorized();
      }
      // Capability-scope check: the endpoint's required scope must be present in the
      // token's scope set. A workflow token therefore cannot reach conversation
      // / memory / skill endpoints it was not granted.
      if (!isProxyRequestAuthorized(path, tokenInfo.capability)) {
        return unauthorized();
      }

      // Principal ownership is mutable authority. Revalidate it for every
      // control RPC so a queued or already-running container loses history,
      // provider-key, and tool access as soon as its requester is no longer the
      // active Workspace owner.
      try {
        await assertRunExecutionAccess(env, tokenInfo.runId);
      } catch {
        return err("Run requester no longer has Workspace access", 403);
      }

      // Existing v1 tokens may finish during the Container rollout grace
      // window. Every newly minted v2 token is fenced to the atomic completion
      // protocol, so split transcript/status mutations are not a convention a
      // current container can bypass. Remove the v1 routes after the rollout
      // window no longer needs compatibility.
      if (rejectsLegacySplitFinalization(tokenInfo, path)) {
        return err("Legacy split finalization is not available", 410);
      }

      recordProxyUsage(path);

      if (isControlRpcPath(path)) {
        // Dispatch in-process: the Takos Worker and executor-host share this
        // worker isolate, so there is no service-binding hop. The proxy token +
        // scope are already verified and body.runId/serviceId are token-bound.
        // The executor host is mounted inside the unified Takos Worker, whose
        // runtime binding set is the full Worker Env. AgentExecutorEnv stays
        // narrow for the container-host helpers; widen only at the in-process
        // control-RPC boundary.
        const dispatched = dispatchControlRpc(
          path,
          body,
          env as unknown as WorkerEnv,
        );
        if (!dispatched) {
          return err(`Unknown control RPC path: ${path}`, 404);
        }
        const forwarded = await dispatched;
        if (
          path === "/api/internal/v1/agent-control/heartbeat" &&
          forwarded.ok
        ) {
          await stub.touchProxyToken?.(token);
        }
        const target = {
          tier,
          containerId: executorContainerId || runId,
        };
        if (await responseSignalsLeaseLost(forwarded)) {
          await revokeProxyTokenBestEffort(stub, token, "lease-lost RPC");
          await revokeRunLeaseProxyTokens(
            env,
            tokenInfo.runId,
            tokenInfo.serviceId,
            tokenInfo.leaseVersion,
            target,
          );
        } else if (
          forwarded.ok &&
          shouldRevokeProxyTokensAfterControlForward(path, body)
        ) {
          await revokeProxyTokenBestEffort(stub, token, "terminal RPC");
          if (path === "/api/internal/v1/agent-control/run-reset") {
            // reset makes the row queued and a fresh lease may be claimed
            // immediately. Revoke only this old identity so a delayed cleanup
            // cannot delete an already-minted replacement token.
            await revokeRunLeaseProxyTokens(
              env,
              tokenInfo.runId,
              tokenInfo.serviceId,
              tokenInfo.leaseVersion,
              target,
            );
          } else {
            await revokeRunProxyTokens(env, tokenInfo.runId, target);
          }
        }
        return forwarded;
      }

      return err(`Unknown proxy path: ${path}`, 404);
    }

    return new Response("takos-executor-host", { status: 200 });
  },

  async scheduled(_event: PlatformScheduledEvent, env: Env): Promise<void> {
    const envError = envGuard(env);
    if (envError) return;
    try {
      await warmTier1Pool(env);
    } catch (error) {
      logError("Executor warm pool cron failed", error, {
        module: "executor-host",
      });
    }
  },
} satisfies PlatformHandler<Env>;

function isTerminalRunStatus(status: unknown): boolean {
  return (
    status === "completed" || status === "failed" || status === "cancelled"
  );
}

const LEGACY_SPLIT_FINALIZATION_PATHS = new Set([
  "/api/internal/v1/agent-control/add-message",
  "/api/internal/v1/agent-control/update-run-status",
  "/api/internal/v1/agent-control/run-fail",
  "/api/internal/v1/agent-control/run-reset",
]);

export function rejectsLegacySplitFinalization(
  tokenInfo: Pick<ProxyTokenInfo, "runtimeProtocolVersion">,
  path: string,
): boolean {
  return (
    (tokenInfo.runtimeProtocolVersion ?? 1) >= 2 &&
    LEGACY_SPLIT_FINALIZATION_PATHS.has(path)
  );
}

function shouldRevokeProxyTokensAfterControlForward(
  path: string,
  body: Record<string, unknown>,
): boolean {
  if (
    path === "/api/internal/v1/agent-control/run-fail" ||
    path === "/api/internal/v1/agent-control/run-reset"
  ) {
    return true;
  }
  if (path === "/api/internal/v1/agent-control/update-run-status") {
    return isTerminalRunStatus(body.status);
  }
  if (path === "/api/internal/v1/agent-control/complete-run") {
    return isTerminalRunStatus(body.status);
  }
  return false;
}

async function responseSignalsLeaseLost(response: Response): Promise<boolean> {
  if (response.status !== 409) return false;
  try {
    const payload = (await response.clone().json()) as Record<string, unknown>;
    const error =
      typeof payload.error === "string"
        ? payload.error.toLowerCase().replaceAll("-", "_").replaceAll(" ", "_")
        : "";
    return (
      error.startsWith("lease_lost") ||
      error === "run_service_mismatch" ||
      error === "run_is_not_active"
    );
  } catch {
    return false;
  }
}

async function revokeProxyTokenBestEffort(
  stub: ExecutorContainerStub,
  token: string,
  reason: string,
): Promise<void> {
  try {
    if (stub.revokeProxyToken) {
      await stub.revokeProxyToken(token);
    }
  } catch (error) {
    logError("Proxy token revoke failed", error, {
      module: "executor-host",
      reason,
    });
  }
}
