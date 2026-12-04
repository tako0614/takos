/**
 * Run state management — DB lookups, heartbeat, status transitions,
 * and run lifecycle handlers for the executor-host subsystem.
 */

import { getDb } from "../../infra/db/index.ts";
import { messages, runs } from "../../infra/db/schema.ts";
import { and, desc, eq, sql } from "drizzle-orm";
import { logError } from "../../shared/utils/logger.ts";
import { affectedRowCount } from "../../shared/utils/affected-row-count.ts";
import type { Env } from "../../shared/types/index.ts";
import type { SqlDatabaseBinding } from "../../shared/types/bindings.ts";
import type { AgentUsage } from "../../application/services/agent/agent-models.ts";
import type { ActiveRunStatus } from "../../application/services/runs/terminal-transition.ts";
import {
  classifyProxyError,
  err,
  ok,
  readRunServiceId,
} from "./executor-utils.ts";
import { getRunBootstrap } from "../../application/services/runs/run-execution-read.ts";

export {
  assertRunExecutionAccess,
  getRunBootstrap,
  readRunBootstrapCapsuleContext,
  resolveExecutionUserIdForRun,
  type RunBootstrap,
  type RunBootstrapCapsuleContext,
} from "../../application/services/runs/run-execution-read.ts";
export { ensureRunLease } from "./executor-run-lease.ts";

// ---------------------------------------------------------------------------
// Proxy / RPC handlers — run lifecycle
// ---------------------------------------------------------------------------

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
