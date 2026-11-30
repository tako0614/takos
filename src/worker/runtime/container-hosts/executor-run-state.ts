/**
 * Run state management — DB lookups, heartbeat, status transitions,
 * and run lifecycle handlers for the executor-host subsystem.
 */

import { getDb } from "../../infra/db/index.ts";
import { messages, runs, threads } from "../../infra/db/schema.ts";
import { and, desc, eq, sql } from "drizzle-orm";
import { logError } from "../../shared/utils/logger.ts";
import { affectedRowCount } from "../../shared/utils/affected-row-count.ts";
import type { SelectOf } from "../../shared/types/drizzle-utils.ts";
import type { Env } from "../../shared/types/index.ts";
import type { SqlDatabaseBinding } from "../../shared/types/bindings.ts";
import type { AgentUsage } from "../../application/services/agent/agent-models.ts";
import type { ActiveRunStatus } from "../../application/services/run-notifier/terminal-transition.ts";
import {
  AuthorizationError,
  NotFoundError,
} from "@takos/worker-platform-utils/errors";
import {
  classifyProxyError,
  err,
  ok,
  readRunServiceId,
} from "./executor-utils.ts";
import { resolveWorkspaceAuthority } from "../../application/services/platform/capabilities.ts";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type RunBootstrap = {
  status: SelectOf<typeof runs>["status"] | null;
  spaceId: string;
  capsuleId?: string;
  runtimeNamespace?: string;
  threadId: string;
  userId: string;
  agentType: string;
};

export type RunBootstrapCapsuleContext = Pick<
  RunBootstrap,
  "capsuleId" | "runtimeNamespace"
>;

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

export function readRunBootstrapCapsuleContext(
  input: string | null | undefined,
): RunBootstrapCapsuleContext {
  const parsed = parseRunInputObject(input);
  if (!parsed) return {};

  const capsuleId = readStringValue(parsed, ["capsule_id"]);
  const runtimeNamespace =
    readStringValue(parsed, [
      "runtimeNamespace",
      "runtime_namespace",
      "runtimeTargetId",
      "runtime_target_id",
    ]) ??
    readNestedStringValue(parsed, ["runtime", "namespace"]) ??
    readNestedStringValue(parsed, ["runtime", "targetId"]) ??
    readNestedStringValue(parsed, ["runtimeBinding", "targetId"]) ??
    readNestedStringValue(parsed, ["runtimeBinding", "target_id"]);

  return {
    ...(capsuleId ? { capsuleId } : {}),
    ...(runtimeNamespace ? { runtimeNamespace } : {}),
  };
}

function parseRunInputObject(
  input: string | null | undefined,
): Record<string, unknown> | null {
  if (!input) return null;
  try {
    const parsed = JSON.parse(input) as unknown;
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed)
    ) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    return null;
  }
  return null;
}

function readStringValue(
  source: Record<string, unknown>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }
  return undefined;
}

function readNestedStringValue(
  source: Record<string, unknown>,
  path: readonly string[],
): string | undefined {
  let current: unknown = source;
  for (const segment of path) {
    if (
      typeof current !== "object" ||
      current === null ||
      Array.isArray(current)
    ) {
      return undefined;
    }
    current = (current as Record<string, unknown>)[segment];
  }
  return typeof current === "string" && current.trim()
    ? current.trim()
    : undefined;
}

export async function resolveExecutionUserIdForRun(
  env: Pick<Env, "DB">,
  runId: string,
): Promise<string> {
  const db = getDb(env.DB);
  const runRow = await db
    .select({
      accountId: runs.accountId,
      requesterAccountId: runs.requesterAccountId,
    })
    .from(runs)
    .where(eq(runs.id, runId))
    .get();

  if (!runRow?.accountId) {
    throw new NotFoundError(`Run ${runId} while resolving execution user`);
  }

  if (!runRow.requesterAccountId) {
    throw new AuthorizationError(
      `Run ${runId} has no explicit requester_account_id`,
    );
  }

  return runRow.requesterAccountId;
}

/**
 * Revalidate the requester represented by a durable Run against the current
 * Workspace Principal owner proof. Queued runs and long-lived containers must
 * not retain authority after the owner witness or Principal is suspended.
 */
export async function assertRunExecutionAccess(
  env: Pick<Env, "DB">,
  runId: string,
): Promise<{ userId: string }> {
  const db = getDb(env.DB);
  const run = await db
    .select({ accountId: runs.accountId })
    .from(runs)
    .where(eq(runs.id, runId))
    .get();
  if (!run) throw new NotFoundError(`Run ${runId}`);
  const userId = await resolveExecutionUserIdForRun(env, runId);
  const authority = await resolveWorkspaceAuthority(
    env.DB,
    run.accountId,
    userId,
  );
  if (!authority) {
    throw new AuthorizationError(
      `Run requester ${userId} no longer has access to account ${run.accountId}`,
    );
  }
  return { userId };
}

export async function getRunBootstrap(
  env: Env,
  runId: string,
): Promise<RunBootstrap> {
  const db = getDb(env.DB);
  const run = await db
    .select({
      id: runs.id,
      status: runs.status,
      accountId: runs.accountId,
      input: runs.input,
      threadId: runs.threadId,
      agentType: runs.agentType,
    })
    .from(runs)
    .where(eq(runs.id, runId))
    .get();

  if (!run) {
    throw new NotFoundError(`Run ${runId}`);
  }

  const thread = await db
    .select({
      accountId: threads.accountId,
    })
    .from(threads)
    .where(eq(threads.id, run.threadId))
    .get();

  if (!thread) {
    throw new NotFoundError(`Thread ${run.threadId}`);
  }

  if (thread.accountId !== run.accountId) {
    throw new AuthorizationError(
      `Thread ${run.threadId} does not belong to account ${run.accountId}`,
    );
  }

  const { userId } = await assertRunExecutionAccess(env, runId);

  return {
    status: run.status,
    spaceId: run.accountId,
    ...readRunBootstrapCapsuleContext(run.input),
    threadId: run.threadId,
    userId,
    agentType: run.agentType,
  };
}

// ---------------------------------------------------------------------------
// Proxy / RPC handlers — run lifecycle
// ---------------------------------------------------------------------------

/**
 * Fence a run-scoped, side-effecting control RPC to the caller's token-bound
 * lease before it mutates or continues executing the run.
 *
 * executor-host overwrites `body.serviceId` with the verified per-run proxy
 * token, but that token stays valid for STALE_PROXY_TOKEN_MS (15min) after the
 * stale-recovery path re-enqueues the run under a NEW serviceId/leaseVersion
 * (stale-worker threshold 5min) — a 5-15min window in which a re-claimed run is
 * owned by a fresh lease while the original container is still alive with a
 * valid token. Without this fence that zombie container could keep writing
 * messages, finalizing memory, emitting events, or executing side-effecting
 * tools for a run that no longer belongs to it. Mirrors the WHERE-clause fences
 * on handleHeartbeat / handleRunFail / handleRunReset.
 *
 * Returns an error Response to short-circuit with, or null when the lease is
 * current. When the body carries no token-bound serviceId (e.g. the in-process
 * local-platform dev path, which is single-process and has no zombie window)
 * the fence is skipped.
 */
export async function ensureRunLease(
  env: Pick<Env, "DB">,
  runId: string,
  body: {
    readonly serviceId?: unknown;
    readonly workerId?: unknown;
    readonly leaseVersion?: unknown;
  },
  options: { readonly allowTerminalRetry?: boolean } = {},
): Promise<Response | null> {
  const serviceId = readRunServiceId(body);
  if (!serviceId) return null;
  const leaseVersion =
    typeof body.leaseVersion === "number" ? body.leaseVersion : null;
  let run:
    | { serviceId: string | null; leaseVersion: number; status: string }
    | undefined;
  try {
    run = await getDb(env.DB)
      .select({
        serviceId: runs.serviceId,
        leaseVersion: runs.leaseVersion,
        status: runs.status,
      })
      .from(runs)
      .where(eq(runs.id, runId))
      .get();
  } catch (error) {
    logError("Run lease lookup failed", error, {
      module: "executor-host",
      runId,
    });
    return err("Run lease lookup failed", 503);
  }
  if (!run) return err("Run not found", 404);
  if (run.serviceId !== serviceId) return err("Lease lost", 409);
  if (leaseVersion !== null && run.leaseVersion !== leaseVersion) {
    return err("Lease lost", 409);
  }
  if (run.status !== "running" && !options.allowTerminalRetry) {
    // Terminal status revokes the executor's authority just like a replaced
    // service/lease. Keep the canonical lease-lost wire signal so the Rust
    // heartbeat/finalization path cancels cleanly instead of retrying failure
    // reporting for a user-cancelled run.
    return err("Lease lost", 409);
  }
  return null;
}

/** Update executor progress using the supplied lease as a write fence. */
export async function updateActiveRunStatus(
  db: SqlDatabaseBinding,
  runId: string,
  totalUsage: AgentUsage,
  status: ActiveRunStatus,
  output?: string,
  error?: string,
  lease?: { serviceId?: string | null; leaseVersion?: number | null },
): Promise<{ updated: boolean; leaseLost: boolean }> {
  const drizzleDb = getDb(db);
  const now = new Date().toISOString();

  const leaseServiceId =
    typeof lease?.serviceId === "string" && lease.serviceId.length > 0
      ? lease.serviceId
      : null;
  const leaseVersion =
    typeof lease?.leaseVersion === "number" ? lease.leaseVersion : null;

  const updateData: {
    status: string;
    startedAt?: string;
    output?: string;
    error?: string;
    usage: string;
  } = {
    status,
    usage: JSON.stringify(totalUsage),
  };

  if (status === "running") {
    updateData.startedAt = now;
  }

  if (output !== undefined) {
    updateData.output = output;
  }

  if (error !== undefined) {
    updateData.error = error;
  }

  // A terminal transition can win after the caller's initial lease check.
  const conditions = [
    eq(runs.id, runId),
    sql`${runs.status} NOT IN ('completed', 'failed', 'cancelled')`,
  ];
  if (leaseServiceId !== null) {
    conditions.push(eq(runs.serviceId, leaseServiceId));
    if (leaseVersion !== null) {
      conditions.push(eq(runs.leaseVersion, leaseVersion));
    }
  }

  const result = await drizzleDb
    .update(runs)
    .set(updateData)
    .where(and(...conditions));
  const updated = affectedRowCount(result) > 0;
  if (updated || leaseServiceId === null) {
    return { updated, leaseLost: false };
  }

  // 0 rows with a lease present: distinguish a lost lease (the run was
  // reclaimed under a new serviceId/leaseVersion) from a rejected state
  // transition. The caller treats `updated: false` as a conflict even when the
  // lease still matches, so terminal states cannot be overwritten.
  const current = await drizzleDb
    .select({
      serviceId: runs.serviceId,
      leaseVersion: runs.leaseVersion,
    })
    .from(runs)
    .where(eq(runs.id, runId))
    .get();
  const leaseLost =
    !current ||
    current.serviceId !== leaseServiceId ||
    (leaseVersion !== null && current.leaseVersion !== leaseVersion);
  return { updated: false, leaseLost };
}

export async function handleHeartbeat(
  body: Record<string, unknown>,
  env: Env,
): Promise<Response> {
  const { runId, leaseVersion } = body as {
    runId: string;
    leaseVersion?: number;
  };
  const serviceId = readRunServiceId(body);
  if (!runId || !serviceId) return err("Missing runId or serviceId", 400);

  try {
    const db = getDb(env.DB);
    const now = new Date().toISOString();
    const conditions = [
      eq(runs.id, runId),
      eq(runs.serviceId, serviceId),
      eq(runs.status, "running"),
    ];
    if (typeof leaseVersion === "number") {
      conditions.push(eq(runs.leaseVersion, leaseVersion));
    }
    const result = await db
      .update(runs)
      .set({ serviceHeartbeat: now })
      .where(and(...conditions));
    if (affectedRowCount(result) === 0) {
      return err("Lease lost", 409);
    }
    return ok({ success: true });
  } catch (e: unknown) {
    logError(`Heartbeat error`, e, { module: "executor-host" });
    const classified = classifyProxyError(e);
    return err(classified.message, classified.status);
  }
}

export async function handleRunStatus(
  body: Record<string, unknown>,
  env: Env,
): Promise<Response> {
  const { runId } = body as { runId?: string };
  if (!runId) return err("Missing runId", 400);

  try {
    const db = getDb(env.DB);
    const row = await db
      .select({ status: runs.status })
      .from(runs)
      .where(eq(runs.id, runId))
      .limit(1);
    return ok({ status: row[0]?.status ?? null });
  } catch (e: unknown) {
    logError(`Run status error`, e, { module: "executor-host" });
    const classified = classifyProxyError(e);
    return err(classified.message, classified.status);
  }
}

export async function handleRunRecord(
  body: Record<string, unknown>,
  env: Env,
): Promise<Response> {
  const { runId } = body as { runId?: string };
  if (!runId) return err("Missing runId", 400);

  try {
    const db = getDb(env.DB);
    const run = await db
      .select({
        status: runs.status,
        input: runs.input,
        parentRunId: runs.parentRunId,
      })
      .from(runs)
      .where(eq(runs.id, runId))
      .get();
    return ok({
      status: run?.status ?? null,
      input: run?.input ?? null,
      parentRunId: run?.parentRunId ?? null,
    });
  } catch (e: unknown) {
    logError("Run record error", e, { module: "executor-host" });
    const classified = classifyProxyError(e);
    return err(classified.message, classified.status);
  }
}

export async function handleRunBootstrap(
  body: Record<string, unknown>,
  env: Env,
): Promise<Response> {
  const { runId } = body as { runId?: string };
  if (!runId) return err("Missing runId", 400);

  try {
    return ok(await getRunBootstrap(env, runId));
  } catch (e: unknown) {
    logError("Run bootstrap error", e, { module: "executor-host" });
    const classified = classifyProxyError(e);
    return err(classified.message, classified.status);
  }
}

export async function handleRunFail(
  body: Record<string, unknown>,
  env: Env,
): Promise<Response> {
  const {
    runId,
    leaseVersion,
    error: errorMessage,
  } = body as {
    runId?: string;
    leaseVersion?: number;
    error?: string;
  };
  const serviceId = readRunServiceId(body);
  if (!runId || !serviceId) return err("Missing runId or serviceId", 400);
  if (typeof errorMessage !== "string" || errorMessage.trim().length === 0) {
    return err("Missing error", 400);
  }

  try {
    const db = getDb(env.DB);
    const conditions = [
      eq(runs.id, runId),
      eq(runs.serviceId, serviceId),
      eq(runs.status, "running"),
    ];
    if (typeof leaseVersion === "number") {
      conditions.push(eq(runs.leaseVersion, leaseVersion));
    }
    const result = await db
      .update(runs)
      .set({
        status: "failed",
        error: errorMessage,
        completedAt: new Date().toISOString(),
      })
      .where(and(...conditions));
    if (affectedRowCount(result) === 0) return err("Lease lost", 409);
    return ok({ success: true, updated: true });
  } catch (e: unknown) {
    logError(`Run fail error`, e, { module: "executor-host" });
    const classified = classifyProxyError(e);
    return err(classified.message, classified.status);
  }
}

export async function handleRunReset(
  body: Record<string, unknown>,
  env: Env,
): Promise<Response> {
  const { runId, leaseVersion } = body as {
    runId: string;
    leaseVersion?: number;
  };
  const serviceId = readRunServiceId(body);
  if (!runId || !serviceId) return err("Missing runId or serviceId", 400);

  try {
    const db = getDb(env.DB);
    const conditions = [
      eq(runs.id, runId),
      eq(runs.serviceId, serviceId),
      eq(runs.status, "running"),
    ];
    if (typeof leaseVersion === "number") {
      conditions.push(eq(runs.leaseVersion, leaseVersion));
    }
    const result = await db
      .update(runs)
      .set({
        status: "queued",
        serviceId: null,
        serviceHeartbeat: null,
        completionKey: null,
        completedAt: null,
      })
      .where(and(...conditions));
    if (affectedRowCount(result) === 0) return err("Lease lost", 409);
    return ok({ success: true });
  } catch (e: unknown) {
    logError(`Run reset error`, e, { module: "executor-host" });
    const classified = classifyProxyError(e);
    return err(classified.message, classified.status);
  }
}

export async function handleIsCancelled(
  body: Record<string, unknown>,
  env: Env,
): Promise<Response> {
  const { runId } = body as { runId?: string };
  if (!runId) return err("Missing runId", 400);

  try {
    const db = getDb(env.DB);
    const run = await db
      .select({
        status: runs.status,
      })
      .from(runs)
      .where(eq(runs.id, runId))
      .get();
    return ok({ cancelled: run?.status === "cancelled" });
  } catch (e: unknown) {
    logError("Is cancelled RPC error", e, { module: "executor-host" });
    const classified = classifyProxyError(e);
    return err(classified.message, classified.status);
  }
}
