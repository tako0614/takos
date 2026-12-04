/** Request-local executor construction and tool control RPC protocol. */

import { logError, logWarn } from "../../shared/utils/logger.ts";
import { loadSkillCapabilityDescriptors } from "../../application/services/agent/skill-descriptors.ts";
import { createToolExecutor } from "../../application/tools/executor-setup.ts";
import type { ToolExecutorLike } from "../../application/tools/executor.ts";
import { AGENT_DISABLED_CUSTOM_TOOLS } from "../../application/tools/tool-policy.ts";
import type { ToolCall } from "../../application/tools/tool-definitions.ts";
import type { RuntimeMcpInterfaceConfig } from "../../application/tools/mcp-tools.ts";
import type { Env } from "../../shared/types/index.ts";
import { classifyProxyError, err, ok } from "./executor-utils.ts";
import {
  assertRunExecutionAccess,
  getRunBootstrap,
} from "../../application/services/runs/run-execution-read.ts";
import { ensureRunLease } from "./executor-run-lease.ts";
import { accountsDelegatedAuthorization } from "../../application/services/identity/accounts-delegation.ts";

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

async function runtimeMcpInterfaceConfig(
  env: Env,
  userId: string,
  dependencies: RemoteToolExecutorFactoryDependencies,
): Promise<RuntimeMcpInterfaceConfig | undefined> {
  const issuer = nonEmptyString(env.OIDC_ISSUER_URL);
  const clientId = nonEmptyString(env.OIDC_CLIENT_ID);
  const encryptionKey = nonEmptyString(env.ENCRYPTION_KEY);
  const baseUrl =
    nonEmptyString(env.TAKOSUMI_ACCOUNTS_INTERNAL_URL) ??
    nonEmptyString(env.TAKOSUMI_ACCOUNTS_URL) ??
    issuer;
  if (!issuer || !clientId || !encryptionKey || !baseUrl) return undefined;
  try {
    const authorization = await dependencies.accountsDelegatedAuthorization({
      db: env.DB,
      encryptionKey,
      userId,
      issuer: issuer.replace(/\/+$/u, ""),
      clientId,
      clientSecret: nonEmptyString(env.OIDC_CLIENT_SECRET) ?? undefined,
      access: "read",
    });
    if (!authorization.workspaceId) return undefined;
    return {
      workspaceId: authorization.workspaceId,
      request: {
        baseUrl,
        token: authorization.accessToken,
        subjectId: authorization.subjectId,
        fetch: dependencies.fetch,
      },
    };
  } catch (error) {
    // A missing/expired delegated Accounts grant removes Interface-backed MCP
    // tools from this run. Never fall back to an operator token or log the
    // delegated credential.
    logWarn("Takosumi MCP Interface discovery is unavailable for this run", {
      module: "executor-host",
      error: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
}

type RemoteToolExecutorIdentity = {
  runId?: unknown;
  serviceId?: unknown;
  workerId?: unknown;
  leaseVersion?: unknown;
};

type NormalizedRemoteToolExecutorIdentity = {
  runId: string;
  serviceId: string | null;
  leaseVersion: number | null;
};

function normalizeRemoteToolExecutorIdentity(
  identity: RemoteToolExecutorIdentity,
): NormalizedRemoteToolExecutorIdentity {
  return {
    runId: typeof identity.runId === "string" ? identity.runId : "",
    serviceId:
      typeof identity.serviceId === "string"
        ? identity.serviceId
        : typeof identity.workerId === "string"
          ? identity.workerId
          : null,
    leaseVersion:
      typeof identity.leaseVersion === "number" ? identity.leaseVersion : null,
  };
}

async function createRemoteToolExecutor(
  runId: string,
  env: Env,
  runAbortSignal?: AbortSignal,
  dependencies: RemoteToolExecutorFactoryDependencies =
    remoteToolExecutorFactoryDependencies,
): Promise<ToolExecutorLike> {
  const bootstrap = await dependencies.getRunBootstrap(env, runId);
  const runtimeMcpInterfaces = await runtimeMcpInterfaceConfig(
    env,
    bootstrap.userId,
    dependencies,
  );

  // The agent acts only for the Workspace Principal. Tool setup revalidates
  // the active Principal, matching owner row, and active legacy owner witness;
  // queued Runs created under stale or forged memberships therefore fail
  // closed before any capability reaches the executor.
  return createToolExecutor({
    env,
    db: env.DB,
    storage: env.TAKOS_OFFLOAD,
    spaceId: bootstrap.spaceId,
    threadId: bootstrap.threadId,
    runId,
    userId: bootstrap.userId,
    loadExtraDescriptors: loadSkillCapabilityDescriptors,
    options: {
      disabledCustomTools: [...AGENT_DISABLED_CUSTOM_TOOLS],
      ...(runtimeMcpInterfaces ? { runtimeMcpInterfaces } : {}),
    },
    runAbortSignal,
  });
}

export interface RemoteToolExecutorDependencies {
  createExecutor(
    runId: string,
    env: Env,
    runAbortSignal?: AbortSignal,
  ): Promise<ToolExecutorLike>;
}

export interface RemoteToolExecutorFactoryDependencies {
  readonly getRunBootstrap: typeof getRunBootstrap;
  readonly accountsDelegatedAuthorization: typeof accountsDelegatedAuthorization;
  readonly fetch: typeof globalThis.fetch;
}

const remoteToolExecutorFactoryDependencies: RemoteToolExecutorFactoryDependencies = {
  getRunBootstrap,
  accountsDelegatedAuthorization,
  fetch: globalThis.fetch.bind(globalThis),
};

/**
 * Build the request-local production executor while allowing tests to replace
 * only its external authority/read seams. The ToolResolver and ToolExecutor
 * remain the same implementations used by the shipped RPC handler.
 */
export function createRemoteToolExecutorDependencies(
  overrides: Partial<RemoteToolExecutorFactoryDependencies> = {},
): RemoteToolExecutorDependencies {
  const dependencies = {
    ...remoteToolExecutorFactoryDependencies,
    ...overrides,
  };
  return {
    createExecutor: (runId, env, runAbortSignal) =>
      createRemoteToolExecutor(
        runId,
        env,
        runAbortSignal,
        dependencies,
      ),
  };
}

const remoteToolExecutorDependencies = createRemoteToolExecutorDependencies();

async function cleanupRequestToolExecutor(
  executor: ToolExecutorLike,
): Promise<void> {
  try {
    await executor.cleanup();
  } catch (error) {
    logWarn("Request-local tool executor cleanup failed", {
      module: "executor-host",
      error: String(error),
    });
  }
}

const DEFAULT_RUN_LEASE_POLL_INTERVAL_MS = 2_000;
const MAX_RUN_LEASE_POLL_INTERVAL_MS = 5_000;

function runLeasePollIntervalMs(env: Env): number {
  const parsed = Number.parseInt(
    env.TAKOS_AGENT_RUN_LEASE_POLL_INTERVAL_MS ?? "",
    10,
  );
  if (!Number.isFinite(parsed)) return DEFAULT_RUN_LEASE_POLL_INTERVAL_MS;
  return Math.max(10, Math.min(MAX_RUN_LEASE_POLL_INTERVAL_MS, parsed));
}

function waitForLeasePoll(
  intervalMs: number,
  stopSignal: AbortSignal,
): Promise<boolean> {
  if (stopSignal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const finish = (shouldPoll: boolean) => {
      clearTimeout(timer);
      stopSignal.removeEventListener("abort", onAbort);
      resolve(shouldPoll);
    };
    const onAbort = () => finish(false);
    const timer = setTimeout(() => finish(true), intervalMs);
    stopSignal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Cross-isolate cancellation fence for long-running MCP/web tools. Poll the
 * authoritative DB lease and requester Principal owner proof at a bounded <=5s cadence
 * for the lifetime of one execute request, then abort that request's local
 * executor when its authority changes.
 */
async function monitorRemoteToolExecutorLease(
  env: Env,
  identity: NormalizedRemoteToolExecutorIdentity,
  abortController: AbortController,
  stopSignal: AbortSignal,
): Promise<void> {
  if (!identity.runId || !identity.serviceId) return;
  const body: Record<string, unknown> = {
    runId: identity.runId,
    serviceId: identity.serviceId,
    ...(identity.leaseVersion !== null
      ? { leaseVersion: identity.leaseVersion }
      : {}),
  };
  const intervalMs = runLeasePollIntervalMs(env);
  while (await waitForLeasePoll(intervalMs, stopSignal)) {
    const leaseError = await ensureRunLease(env, identity.runId, body);
    if (leaseError) {
      // A transient DB failure is not evidence that authority was revoked. Keep
      // polling; the tool's own timeout remains the availability bound.
      if (leaseError.status !== 404 && leaseError.status !== 409) continue;
      abortController.abort();
      return;
    }
    try {
      await assertRunExecutionAccess(env, identity.runId);
    } catch {
      abortController.abort();
      return;
    }
  }
}

export async function handleToolCatalog(
  body: Record<string, unknown>,
  env: Env,
  dependencies: RemoteToolExecutorDependencies = remoteToolExecutorDependencies,
): Promise<Response> {
  const { runId } = body as { runId?: string };
  if (!runId) return err("Missing runId", 400);

  let executor: ToolExecutorLike | null = null;
  try {
    executor = await dependencies.createExecutor(runId, env);
    return ok({
      tools: executor.getAvailableTools().map((tool) => ({
        ...tool,
        // This is an executor-host protocol attestation, not provider-supplied
        // metadata: execute() installs the same side-effect name set into the
        // Worker-owned ToolOperation fence before dispatch.
        durable_idempotency: tool.side_effects === true,
      })),
      mcpFailedServers: executor.mcpFailedServers,
    });
  } catch (e: unknown) {
    logError("Tool catalog RPC error", e, { module: "executor-host" });
    const classified = classifyProxyError(e);
    return err(classified.message, classified.status);
  } finally {
    if (executor) await cleanupRequestToolExecutor(executor);
  }
}

export async function handleToolExecute(
  body: Record<string, unknown>,
  env: Env,
  dependencies: RemoteToolExecutorDependencies = remoteToolExecutorDependencies,
): Promise<Response> {
  const { runId, toolCall, idempotencyKey } = body as {
    runId?: string;
    toolCall?: ToolCall;
    idempotencyKey?: unknown;
  };
  if (!runId || !toolCall || typeof toolCall !== "object") {
    return err("Missing runId or toolCall", 400);
  }
  if (
    typeof toolCall.id !== "string" ||
    typeof toolCall.name !== "string" ||
    typeof toolCall.arguments !== "object" ||
    toolCall.arguments == null
  ) {
    return err("Invalid toolCall payload", 400);
  }
  if (
    idempotencyKey !== undefined &&
    (typeof idempotencyKey !== "string" ||
      idempotencyKey.trim().length === 0 ||
      new TextEncoder().encode(idempotencyKey.trim()).byteLength > 512)
  ) {
    return err("Invalid idempotencyKey", 400);
  }

  // A superseded container must not keep running side-effecting tools (deploys,
  // space-file writes) for a run a fresh lease now owns — idempotency.ts only
  // dedups identical runId+tool+args, not divergent A-vs-B calls.
  const leaseError = await ensureRunLease(env, runId, body);
  if (leaseError) return leaseError;

  const identity = normalizeRemoteToolExecutorIdentity(body);
  const abortController = new AbortController();
  let executor: ToolExecutorLike | null = null;
  try {
    executor = await dependencies.createExecutor(
      runId,
      env,
      abortController.signal,
    );
    const stopMonitor = new AbortController();
    const monitor = monitorRemoteToolExecutorLease(
      env,
      identity,
      abortController,
      stopMonitor.signal,
    );
    try {
      const result = await executor.execute(
        toolCall,
        typeof idempotencyKey === "string"
          ? { idempotencyKey: idempotencyKey.trim() }
          : undefined,
      );
      // Cancellation can race a handler that ignores AbortSignal. Never return
      // its stale result to the superseded container.
      if (abortController.signal.aborted) return err("Lease lost", 409);
      return ok(result);
    } finally {
      stopMonitor.abort();
      await monitor;
    }
  } catch (e: unknown) {
    if (abortController.signal.aborted) return err("Lease lost", 409);
    logError("Tool execute RPC error", e, { module: "executor-host" });
    const classified = classifyProxyError(e);
    return err(classified.message, classified.status);
  } finally {
    abortController.abort();
    if (executor) await cleanupRequestToolExecutor(executor);
  }
}

export async function handleToolCleanup(
  body: Record<string, unknown>,
): Promise<Response> {
  const { runId } = body as { runId?: string };
  if (!runId) return err("Missing runId", 400);

  // Executors are request-local, so all resources are already released by the
  // catalog/execute request boundary. Keep cleanup idempotent in the protocol.
  return ok({ success: true });
}
