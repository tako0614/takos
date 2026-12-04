/** Lease-fenced terminal transcript validation and completion protocol. */

import { getDb } from "../../infra/db/index.ts";
import { runs } from "../../infra/db/schema.ts";
import { eq } from "drizzle-orm";
import { logError, logWarn } from "../../shared/utils/logger.ts";
import {
  completeRunAtomically,
  type CompleteRunMessage,
  type CompleteRunResult,
  type CompleteRunStatus,
} from "../../application/services/agent/complete-run.ts";
import { dispatchTerminalIndexOutbox } from "../../application/services/run-notifier/index-outbox.ts";
import { dispatchRunNotificationOutbox } from "../../application/services/notifications/run-outbox.ts";
import {
  buildTerminalPayload,
  buildRunNotifierEmitPayload,
  buildRunNotifierEmitRequest,
  getRunNotifierStub,
} from "../../application/services/run-notifier/index.ts";
import type { ToolCall } from "../../application/tools/tool-definitions.ts";
import type { Env } from "../../shared/types/index.ts";
import {
  classifyProxyError,
  err,
  ok,
  readRunServiceId,
} from "./executor-utils.ts";
import { ensureRunLease } from "./executor-run-lease.ts";
import { engineCheckpointR2KeyFromStored } from "./executor-checkpoint.ts";

export function parseCompleteRunMessages(
  value: unknown,
): CompleteRunMessage[] | null {
  const MAX_MESSAGES = 256;
  const MAX_MESSAGE_BYTES = 512 * 1024;
  const MAX_TRANSCRIPT_BYTES = 8 * 1024 * 1024;
  const MAX_METADATA_BYTES = 64 * 1024;
  const MAX_TOOL_ARGUMENT_BYTES = 256 * 1024;
  const MAX_TOOL_CALLS_PER_MESSAGE = 16;
  const MAX_IDENTIFIER_LENGTH = 256;
  const MAX_JSON_DEPTH = 32;
  const MAX_JSON_NODES = 4_096;
  const isBoundedJson = (root: unknown): boolean => {
    const pending: Array<{ value: unknown; depth: number }> = [
      { value: root, depth: 0 },
    ];
    const seen = new WeakSet<object>();
    let nodes = 0;
    while (pending.length > 0) {
      const current = pending.pop()!;
      nodes++;
      if (nodes > MAX_JSON_NODES || current.depth > MAX_JSON_DEPTH)
        return false;
      const item = current.value;
      if (
        item === null ||
        typeof item === "string" ||
        typeof item === "boolean"
      ) {
        continue;
      }
      if (typeof item === "number") {
        if (!Number.isFinite(item)) return false;
        continue;
      }
      if (!item || typeof item !== "object") return false;
      if (seen.has(item)) return false;
      seen.add(item);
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
  };
  const jsonBytes = (item: unknown): number | null => {
    try {
      return encoder.encode(JSON.stringify(item)).byteLength;
    } catch {
      return null;
    }
  };
  if (!Array.isArray(value) || value.length > MAX_MESSAGES) return null;
  const messages: CompleteRunMessage[] = [];
  const pendingToolCallIds = new Set<string>();
  const seenToolCallIds = new Set<string>();
  const encoder = new TextEncoder();
  let transcriptBytes = 0;
  for (const candidate of value) {
    transcriptBytes += 32;
    if (transcriptBytes > MAX_TRANSCRIPT_BYTES) return null;
    if (!candidate || typeof candidate !== "object") return null;
    const item = candidate as Record<string, unknown>;
    if (
      (item.role !== "assistant" && item.role !== "tool") ||
      typeof item.content !== "string"
    ) {
      return null;
    }
    const contentBytes = encoder.encode(item.content).byteLength;
    transcriptBytes += contentBytes;
    if (
      contentBytes > MAX_MESSAGE_BYTES ||
      transcriptBytes > MAX_TRANSCRIPT_BYTES
    ) {
      return null;
    }
    if (
      item.metadata !== undefined &&
      (!item.metadata ||
        typeof item.metadata !== "object" ||
        Array.isArray(item.metadata) ||
        (Object.getPrototypeOf(item.metadata) !== Object.prototype &&
          Object.getPrototypeOf(item.metadata) !== null))
    ) {
      return null;
    }
    if (
      item.metadata !== undefined &&
      (() => {
        if (!isBoundedJson(item.metadata)) return true;
        const bytes = jsonBytes(item.metadata);
        if (bytes === null) return true;
        transcriptBytes += bytes;
        return (
          bytes > MAX_METADATA_BYTES || transcriptBytes > MAX_TRANSCRIPT_BYTES
        );
      })()
    ) {
      return null;
    }
    const toolCallId =
      typeof item.tool_call_id === "string" ? item.tool_call_id : undefined;
    if (item.role === "tool") {
      if (toolCallId) {
        transcriptBytes += encoder.encode(toolCallId).byteLength;
        if (transcriptBytes > MAX_TRANSCRIPT_BYTES) return null;
      }
      if (
        item.tool_calls !== undefined ||
        !toolCallId ||
        toolCallId.length > MAX_IDENTIFIER_LENGTH ||
        !pendingToolCallIds.delete(toolCallId)
      ) {
        return null;
      }
    } else if (pendingToolCallIds.size > 0) {
      // A new assistant item cannot start until every result for the prior
      // parallel tool-call batch is present.
      return null;
    } else if (item.tool_call_id !== undefined) {
      return null;
    }
    let toolCalls: ToolCall[] | undefined;
    if (item.tool_calls !== undefined) {
      if (
        !Array.isArray(item.tool_calls) ||
        item.tool_calls.length > MAX_TOOL_CALLS_PER_MESSAGE
      ) {
        return null;
      }
      toolCalls = [];
      for (const call of item.tool_calls) {
        if (!call || typeof call !== "object") return null;
        const flat = call as Record<string, unknown>;
        if (
          typeof flat.id !== "string" ||
          !flat.id ||
          flat.id.length > MAX_IDENTIFIER_LENGTH ||
          typeof flat.name !== "string" ||
          !flat.name ||
          flat.name.length > MAX_IDENTIFIER_LENGTH ||
          !flat.arguments ||
          typeof flat.arguments !== "object" ||
          Array.isArray(flat.arguments)
        ) {
          return null;
        }
        if (!isBoundedJson(flat.arguments)) return null;
        const argumentBytes = jsonBytes(flat.arguments);
        if (argumentBytes === null) return null;
        transcriptBytes +=
          encoder.encode(flat.id).byteLength +
          encoder.encode(flat.name).byteLength +
          argumentBytes +
          24;
        if (
          argumentBytes > MAX_TOOL_ARGUMENT_BYTES ||
          transcriptBytes > MAX_TRANSCRIPT_BYTES
        ) {
          return null;
        }
        if (seenToolCallIds.has(flat.id)) return null;
        seenToolCallIds.add(flat.id);
        pendingToolCallIds.add(flat.id);
        toolCalls.push({
          id: flat.id,
          name: flat.name,
          arguments: flat.arguments as Record<string, unknown>,
        });
      }
    }
    messages.push({
      role: item.role,
      content: item.content,
      ...(toolCalls ? { tool_calls: toolCalls } : {}),
      ...(toolCallId ? { tool_call_id: toolCallId } : {}),
      ...(item.metadata
        ? { metadata: item.metadata as Record<string, unknown> }
        : {}),
    });
  }
  return pendingToolCallIds.size === 0 ? messages : null;
}

/** Run ordered effects only after the terminal SQL transaction commits. */
async function runCommittedCompletionFollowUps(input: {
  env: Env;
  runId: string;
  status: CompleteRunStatus;
  messages: CompleteRunMessage[];
  terminalPayload: Record<string, unknown>;
  terminalCheckpoint: string | null;
  completionKey: string;
  eventId: number | null;
}): Promise<void> {
  const {
    env,
    runId,
    status,
    messages,
    terminalPayload,
    terminalCheckpoint,
    completionKey,
    eventId,
  } = input;
  const committedCheckpointKey = engineCheckpointR2KeyFromStored(
    terminalCheckpoint,
  );
  if (env.TAKOS_OFFLOAD && committedCheckpointKey) {
    await env.TAKOS_OFFLOAD.delete(committedCheckpointKey).catch(
      (checkpointCleanupError) => {
        logWarn("Committed engine checkpoint cleanup failed", {
          module: "executor-host",
          runId,
          error: String(checkpointCleanupError),
        });
      },
    );
  }

  // Commit first. A notifier failure cannot roll back or split transcript,
  // outcome, usage, and terminal replay evidence.
  try {
    const stub = getRunNotifierStub(env, runId);
    for (const [index, message] of messages.entries()) {
      if (message.role !== "assistant" || !message.content) continue;
      await stub.fetch(
        buildRunNotifierEmitRequest({
          ...buildRunNotifierEmitPayload(
            runId,
            "message",
            { content: message.content },
            null,
          ),
          dedup_key: `run:${runId}:completion:${completionKey}:message:${index}`,
        }),
      );
    }
    await stub.fetch(
      buildRunNotifierEmitRequest({
        ...buildRunNotifierEmitPayload(
          runId,
          status === "failed" ? "error" : status,
          terminalPayload,
          eventId,
        ),
        dedup_key: `run:${runId}:completion:${completionKey}:terminal-status:${status}`,
      }),
    );
  } catch (notifyError) {
    logWarn("Complete-run notifier emit failed", {
      module: "executor-host",
      runId,
      error: String(notifyError),
    });
  }

  try {
    await dispatchRunNotificationOutbox(env, { completionKey });
  } catch (notificationError) {
    logWarn("Complete-run user notification failed", {
      module: "executor-host",
      runId,
      error: String(notificationError),
    });
  }

  // The transaction already made these jobs durable. Flush only after the
  // best-effort notifier writes so the indexer normally observes the full
  // tool/message event stream. Runner cron still recovers queued or
  // crash-left rows, and the indexer merges SQL terminal evidence when the
  // notifier could not persist an offload segment.
  try {
    await dispatchTerminalIndexOutbox(env, { completionKey });
  } catch (indexError) {
    logWarn("Complete-run index outbox flush failed", {
      module: "executor-host",
      runId,
      error: String(indexError),
    });
  }
}

type CompleteRunFields = {
  runId: string;
  serviceId: string;
  status: CompleteRunStatus;
  messages: CompleteRunMessage[];
  leaseVersion: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number | undefined;
};

function decodeCompleteRunFields(
  body: Record<string, unknown>,
  runId: string | null,
  serviceId: string | null,
): CompleteRunFields | string {
  const status = body.status as CompleteRunStatus | undefined;
  const usage = body.usage as Record<string, unknown> | undefined;
  const messages = parseCompleteRunMessages(body.messages);
  const leaseVersion = body.leaseVersion;
  const inputTokens = usage?.inputTokens;
  const outputTokens = usage?.outputTokens;
  const cachedInputTokens = usage?.cachedInputTokens;
  const validUsageInteger = (value: unknown): value is number =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  if (!runId) return "run_id";
  if (!serviceId) return "service_id";
  if (status !== "completed" && status !== "failed") {
    return "status";
  }
  if (!usage) return "usage";
  if (!validUsageInteger(inputTokens)) {
    return "input_tokens";
  }
  if (!validUsageInteger(outputTokens)) {
    return "output_tokens";
  }
  if (
    cachedInputTokens !== undefined &&
    (!validUsageInteger(cachedInputTokens) || cachedInputTokens > inputTokens)
  ) {
    return "cached_input_tokens";
  }
  if (
    typeof leaseVersion !== "number" ||
    !Number.isSafeInteger(leaseVersion) ||
    leaseVersion < 0
  ) {
    return "lease_version";
  }
  if (messages === null) return "transcript";
  return {
    runId,
    serviceId,
    status,
    messages,
    leaseVersion,
    inputTokens,
    outputTokens,
    cachedInputTokens,
  };
}

/**
 * Commit the product-owned transcript and terminal run ledger as one
 * lease-fenced DB operation. The notifier is deliberately post-commit and
 * best-effort; SQL remains replay authority.
 */
export async function handleCompleteRun(
  body: Record<string, unknown>,
  env: Env,
): Promise<Response> {
  const rawRunId = typeof body.runId === "string" ? body.runId : null;
  const rawServiceId = readRunServiceId(body);
  const fields = decodeCompleteRunFields(body, rawRunId, rawServiceId);
  const rejectInvalidPayload = (reason: string): Response => {
    logWarn("Complete run payload rejected", {
      module: "executor-host",
      ...(rawRunId ? { runId: rawRunId } : {}),
      reason,
    });
    return err(`Invalid complete-run payload: ${reason}`, 400);
  };
  if (typeof fields === "string") return rejectInvalidPayload(fields);
  const {
    runId,
    serviceId,
    status,
    messages,
    leaseVersion,
    inputTokens,
    outputTokens,
    cachedInputTokens,
  } = fields;
  // completeRunAtomically owns both the active-lease CAS and exact committed
  // outcome replay check. Allow the same token-bound terminal lease to reach
  // that replay check; a reclaimed service/lease remains fenced immediately.
  const leaseError = await ensureRunLease(env, runId, body, {
    allowTerminalRetry: true,
  });
  if (leaseError) return leaseError;
  const output = typeof body.output === "string" ? body.output : undefined;
  const errorMessage = typeof body.error === "string" ? body.error : undefined;
  if (output !== undefined && new TextEncoder().encode(output).byteLength > 512 * 1024) {
    return rejectInvalidPayload("output_size");
  }
  if (errorMessage !== undefined && new TextEncoder().encode(errorMessage).byteLength > 64 * 1024) {
    return rejectInvalidPayload("error_size");
  }
  const terminalRun = await getDb(env.DB)
    .select({
      sessionId: runs.sessionId,
      threadId: runs.threadId,
      engineCheckpoint: runs.engineCheckpoint,
    })
    .from(runs)
    .where(eq(runs.id, runId))
    .get();
  if (!terminalRun?.threadId) return err("Run not found", 404);
  const normalizedUsage = {
    inputTokens,
    outputTokens,
    ...(cachedInputTokens !== undefined
      ? { cacheReadTokens: cachedInputTokens }
      : {}),
  };
  const terminalPayload = buildTerminalPayload(
    runId,
    status,
    {
      ...(status === "completed" ? { success: true } : {}),
      ...(output !== undefined ? { output } : {}),
      ...(errorMessage !== undefined
        ? { error: errorMessage, message: errorMessage }
        : {}),
      usage: normalizedUsage,
    },
    terminalRun?.sessionId ?? null,
  );

  let result: CompleteRunResult;
  try {
    result = await completeRunAtomically(
      env.DB,
      {
        runId,
        threadId: terminalRun.threadId,
        serviceId,
        leaseVersion,
        status,
        usage: normalizedUsage,
        output,
        error: errorMessage,
        messages,
        terminalEvent: terminalPayload,
      },
      {
        offloadBucket: env.TAKOS_OFFLOAD,
        expectedEngineCheckpoint: terminalRun.engineCheckpoint,
      },
    );
    if (!result.committed) {
      return err("Lease lost", 409);
    }
  } catch (error) {
    logError("Complete-run atomic commit failed", error, {
      module: "executor-host",
      runId,
    });
    const classified = classifyProxyError(error);
    return err(classified.message, classified.status);
  }

  try {
    await runCommittedCompletionFollowUps({
      env,
      runId,
      status,
      messages,
      terminalPayload,
      terminalCheckpoint: terminalRun.engineCheckpoint,
      completionKey: result.completionKey,
      eventId: result.eventId,
    });
    return ok({
      success: true,
      committed: true,
      idempotent: result.idempotent,
    });
  } catch (error) {
    logError("Complete-run post-commit follow-up failed", error, {
      module: "executor-host",
      runId,
    });
    const classified = classifyProxyError(error);
    return err(classified.message, classified.status);
  }
}
