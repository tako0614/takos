/** Lease-fenced engine checkpoint validation and durable state protocol. */

import { getDb } from "../../infra/db/index.ts";
import { runs, toolOperations } from "../../infra/db/schema.ts";
import { and, eq, isNull } from "drizzle-orm";
import { logError, logWarn } from "../../shared/utils/logger.ts";
import { affectedRowCount } from "../../shared/utils/affected-row-count.ts";
import type { Env } from "../../shared/types/index.ts";
import { err, ok, readRunServiceId } from "./executor-utils.ts";
import { ensureRunLease } from "./executor-run-lease.ts";

const MAX_ENGINE_CHECKPOINT_BYTES = 16 * 1024 * 1024;
// Cloudflare D1 limits one string/table row to 2,000,000 bytes. A valid Run
// input can already approach the product's 1 MiB request cap, so keep at least
// ~450 KiB of row headroom and offload larger opaque state to TAKOS_OFFLOAD.
const MAX_INLINE_ENGINE_CHECKPOINT_BYTES = 512 * 1024;
const ENGINE_CHECKPOINT_R2_PREFIX = "r2:";
const ENGINE_CHECKPOINT_STATUSES = new Set([
  "running",
  "paused",
  "failed",
  "timed_out",
  "cancelled",
]);

type EngineCheckpointUsage = {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
};

type StoredEngineCheckpoint = {
  checkpoint: Record<string, unknown>;
  usage: EngineCheckpointUsage;
};

const UNCERTAIN_SIDE_EFFECT_FATAL_ERROR =
  "side-effect outcome is uncertain; verify remote state before issuing a new operation; automatic replay is blocked";

const EMPTY_ENGINE_CHECKPOINT_USAGE: EngineCheckpointUsage = {
  inputTokens: 0,
  outputTokens: 0,
  cachedInputTokens: 0,
};

function parseEngineCheckpointUsage(
  value: unknown,
): EngineCheckpointUsage | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const usage = value as Record<string, unknown>;
  const inputTokens = usage.inputTokens;
  const outputTokens = usage.outputTokens;
  const cachedInputTokens = usage.cachedInputTokens;
  if (
    typeof inputTokens !== "number" ||
    !Number.isSafeInteger(inputTokens) ||
    inputTokens < 0 ||
    typeof outputTokens !== "number" ||
    !Number.isSafeInteger(outputTokens) ||
    outputTokens < 0 ||
    typeof cachedInputTokens !== "number" ||
    !Number.isSafeInteger(cachedInputTokens) ||
    cachedInputTokens < 0 ||
    cachedInputTokens > inputTokens
  ) {
    return null;
  }
  return { inputTokens, outputTokens, cachedInputTokens };
}

function parseEngineCheckpoint(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  if (!isBoundedCheckpointJson(value)) return null;
  const checkpoint = value as Record<string, unknown>;
  const state = checkpoint.state_json;
  if (
    typeof checkpoint.session_id !== "string" ||
    checkpoint.session_id.length === 0 ||
    checkpoint.session_id.length > 128 ||
    typeof checkpoint.loop_id !== "string" ||
    checkpoint.loop_id.length === 0 ||
    checkpoint.loop_id.length > 128 ||
    typeof checkpoint.current_node !== "string" ||
    checkpoint.current_node.length === 0 ||
    checkpoint.current_node.length > 256 ||
    typeof checkpoint.status !== "string" ||
    !ENGINE_CHECKPOINT_STATUSES.has(checkpoint.status) ||
    !state ||
    typeof state !== "object" ||
    Array.isArray(state)
  ) {
    return null;
  }
  const stateObject = state as Record<string, unknown>;
  if (
    stateObject.session_id !== checkpoint.session_id ||
    stateObject.loop_id !== checkpoint.loop_id ||
    stateObject.execution_profile !== "external_context"
  ) {
    return null;
  }
  return checkpoint;
}

function parseStoredEngineCheckpoint(
  value: unknown,
): StoredEngineCheckpoint | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const stored = value as Record<string, unknown>;
  const checkpoint = parseEngineCheckpoint(stored.checkpoint);
  const usage = parseEngineCheckpointUsage(stored.usage);
  return checkpoint && usage ? { checkpoint, usage } : null;
}

function isBoundedCheckpointJson(value: unknown): boolean {
  const pending: Array<{ value: unknown; depth: number }> = [
    { value, depth: 0 },
  ];
  let nodes = 0;
  while (pending.length > 0) {
    const current = pending.pop()!;
    nodes++;
    if (nodes > 50_000 || current.depth > 64) return false;
    const item = current.value;
    if (
      item === null ||
      typeof item === "string" ||
      typeof item === "boolean" ||
      (typeof item === "number" && Number.isFinite(item))
    ) {
      continue;
    }
    if (!item || typeof item !== "object") return false;
    if (Array.isArray(item)) {
      for (const child of item) {
        pending.push({ value: child, depth: current.depth + 1 });
      }
      continue;
    }
    const prototype = Object.getPrototypeOf(item);
    if (prototype !== Object.prototype && prototype !== null) return false;
    for (const child of Object.values(item as Record<string, unknown>)) {
      pending.push({ value: child, depth: current.depth + 1 });
    }
  }
  return true;
}

function engineCheckpointR2Key(
  runId: string,
  serviceId: string,
  leaseVersion: number,
): string {
  return `agent-checkpoints/${encodeURIComponent(runId)}/${encodeURIComponent(serviceId)}/${leaseVersion}/${crypto.randomUUID()}.json`;
}

export function engineCheckpointR2KeyFromStored(
  stored: string | null | undefined,
): string | null {
  if (!stored?.startsWith(ENGINE_CHECKPOINT_R2_PREFIX)) return null;
  const key = stored.slice(ENGINE_CHECKPOINT_R2_PREFIX.length);
  return key || null;
}

async function loadStoredEngineCheckpoint(
  env: Env,
  stored: string,
): Promise<StoredEngineCheckpoint | null> {
  let serialized = stored;
  if (stored.startsWith(ENGINE_CHECKPOINT_R2_PREFIX)) {
    const key = engineCheckpointR2KeyFromStored(stored);
    if (!key || !env.TAKOS_OFFLOAD) return null;
    const object = await env.TAKOS_OFFLOAD.get(key);
    if (!object || object.size > MAX_ENGINE_CHECKPOINT_BYTES) return null;
    serialized = await object.text();
  }
  if (
    new TextEncoder().encode(serialized).byteLength >
    MAX_ENGINE_CHECKPOINT_BYTES
  ) {
    return null;
  }
  try {
    return parseStoredEngineCheckpoint(JSON.parse(serialized));
  } catch {
    return null;
  }
}

function validCheckpointLeaseVersion(
  serviceId: string | null,
  value: unknown,
): value is number | null | undefined {
  if (!serviceId && (value === undefined || value === null)) return true;
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function supportsFatalCheckpointProtocol(value: unknown): boolean {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 2;
}

export async function handleEngineCheckpointSave(
  body: Record<string, unknown>,
  env: Env,
): Promise<Response> {
  const runId = typeof body.runId === "string" ? body.runId : null;
  const serviceId = readRunServiceId(body);
  const leaseVersion = body.leaseVersion;
  const checkpoint = parseEngineCheckpoint(body.checkpoint);
  const usage = parseEngineCheckpointUsage(body.usage);
  if (
    !runId ||
    !checkpoint ||
    !usage ||
    !validCheckpointLeaseVersion(serviceId, leaseVersion)
  ) {
    return err("Invalid engine checkpoint payload", 400);
  }
  let serialized: string;
  try {
    serialized = JSON.stringify({ checkpoint, usage });
  } catch {
    return err("Invalid engine checkpoint payload", 400);
  }
  if (
    new TextEncoder().encode(serialized).byteLength >
    MAX_ENGINE_CHECKPOINT_BYTES
  ) {
    return err("Engine checkpoint is too large", 413);
  }
  const leaseError = await ensureRunLease(env, runId, body);
  if (leaseError) return leaseError;

  const conditions = [eq(runs.id, runId), eq(runs.status, "running")];
  if (serviceId) conditions.push(eq(runs.serviceId, serviceId));
  if (typeof leaseVersion === "number") {
    conditions.push(eq(runs.leaseVersion, leaseVersion));
  }
  try {
    const db = getDb(env.DB);
    const current = await db
      .select({ checkpoint: runs.engineCheckpoint })
      .from(runs)
      .where(and(...conditions))
      .get();
    if (!current) return err("Lease lost", 409);
    conditions.push(
      current.checkpoint === null
        ? isNull(runs.engineCheckpoint)
        : eq(runs.engineCheckpoint, current.checkpoint),
    );

    let stored = serialized;
    let stagedKey: string | null = null;
    if (
      new TextEncoder().encode(serialized).byteLength >
      MAX_INLINE_ENGINE_CHECKPOINT_BYTES
    ) {
      if (
        !env.TAKOS_OFFLOAD ||
        !serviceId ||
        typeof leaseVersion !== "number"
      ) {
        return err("TAKOS_OFFLOAD is required for this engine checkpoint", 503);
      }
      stagedKey = engineCheckpointR2Key(runId, serviceId, leaseVersion);
      await env.TAKOS_OFFLOAD.put(stagedKey, serialized, {
        httpMetadata: { contentType: "application/json" },
      });
      stored = `${ENGINE_CHECKPOINT_R2_PREFIX}${stagedKey}`;
    }
    const update = await db
      .update(runs)
      .set({
        engineCheckpoint: stored,
        engineCheckpointUpdatedAt: new Date().toISOString(),
      })
      .where(and(...conditions))
      .run();
    if (affectedRowCount(update) !== 1) {
      if (stagedKey && env.TAKOS_OFFLOAD) {
        await env.TAKOS_OFFLOAD.delete(stagedKey).catch(() => undefined);
      }
      return err("Lease lost", 409);
    }
    const previousKey = engineCheckpointR2KeyFromStored(current.checkpoint);
    if (previousKey && previousKey !== stagedKey && env.TAKOS_OFFLOAD) {
      await env.TAKOS_OFFLOAD.delete(previousKey).catch((cleanupError) => {
        logWarn("Replaced engine checkpoint cleanup failed", {
          module: "executor-host",
          runId,
          error: String(cleanupError),
        });
      });
    }
    return ok({ saved: true });
  } catch (error) {
    logError("Engine checkpoint save failed", error, {
      module: "executor-host",
      runId,
    });
    return err("Engine checkpoint save failed", 503);
  }
}

export async function handleEngineCheckpointLoad(
  body: Record<string, unknown>,
  env: Env,
): Promise<Response> {
  const runId = typeof body.runId === "string" ? body.runId : null;
  const serviceId = readRunServiceId(body);
  const leaseVersion = body.leaseVersion;
  if (!runId || !validCheckpointLeaseVersion(serviceId, leaseVersion)) {
    return err("Invalid engine checkpoint request", 400);
  }
  const leaseError = await ensureRunLease(env, runId, body);
  if (leaseError) return leaseError;
  try {
    const db = getDb(env.DB);
    const row = await db
      .select({ checkpoint: runs.engineCheckpoint })
      .from(runs)
      .where(eq(runs.id, runId))
      .get();
    if (!row) return err("Run not found", 404);
    // The operation ledger is the durable authority for commit-ambiguous side
    // effects. It also closes the tiny crash window between tool-execute
    // returning `outcome_uncertain` and the engine saving its next checkpoint.
    const uncertainOperation = await db
      .select({ id: toolOperations.id })
      .from(toolOperations)
      .where(
        and(
          eq(toolOperations.runId, runId),
          eq(toolOperations.status, "uncertain"),
        ),
      )
      .get();
    const authoritativeFatalError = uncertainOperation
      ? UNCERTAIN_SIDE_EFFECT_FATAL_ERROR
      : null;
    if (
      authoritativeFatalError &&
      !supportsFatalCheckpointProtocol(body.checkpointProtocolVersion)
    ) {
      // v1 wrappers ignore the v2 fatalError response field and would recover a
      // Cancelled checkpoint as a generic engine failure. Return the canonical
      // reason as a non-retryable conflict instead; released v1 wrappers already
      // map this marker to atomic failed completion without model/tool replay.
      return err(authoritativeFatalError, 409);
    }
    if (!row.checkpoint) {
      return ok({
        checkpoint: null,
        usage: EMPTY_ENGINE_CHECKPOINT_USAGE,
        fatalError: authoritativeFatalError,
      });
    }
    const parsed = await loadStoredEngineCheckpoint(env, row.checkpoint);
    if (!parsed) {
      if (authoritativeFatalError) {
        return ok({
          checkpoint: null,
          usage: EMPTY_ENGINE_CHECKPOINT_USAGE,
          fatalError: authoritativeFatalError,
        });
      }
      return err("Stored engine checkpoint is invalid", 500);
    }
    return ok({
      ...parsed,
      fatalError: authoritativeFatalError,
    });
  } catch (error) {
    logError("Engine checkpoint load failed", error, {
      module: "executor-host",
      runId,
    });
    return err("Engine checkpoint load failed", 503);
  }
}
