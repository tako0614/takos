/**
 * Agent Runner Messages & Conversation History
 *
 * Load, hydrate and compose a Run conversation history.
 */

import type { Env } from "../../../shared/types/index.ts";
import type { AgentMessage } from "./agent-models.ts";
import { getDb, messages, runs, threads } from "../../../infra/db/index.ts";
import { and, desc, eq, sql } from "drizzle-orm";
import { resolveHistoryTokenBudget } from "./prompt-budget.ts";
import { hydrateMessageBatches } from "../offload/message-hydration.ts";
import {
  buildThreadContextMessage,
  queryRelevantThreadMessages,
} from "./thread-context-read.ts";
import { logInfo, logWarn } from "../../../shared/utils/logger.ts";
import {
  THREAD_CONTEXT_MAX_CHARS,
  THREAD_RETRIEVAL_MIN_SCORE,
  THREAD_RETRIEVAL_TOP_K,
} from "../../../shared/config/limits.ts";
import { safeJsonParseOrDefault } from "../../../shared/utils/index.ts";
import {
  buildDelegationSystemMessage,
  buildDelegationUserMessage,
  getDelegationPacketFromRunInput,
} from "./delegation.ts";
import type { SqlDatabaseBinding } from "../../../shared/types/bindings.ts";
import { projectConversationHistory } from "./conversation-history-projection.ts";

export {
  groupCoherentHistoryCandidates,
  isValidToolCallsArray,
  type ConversationHistoryCandidate,
} from "./conversation-history-projection.ts";

export interface ConversationHistoryDeps {
  db: SqlDatabaseBinding;
  env: Env;
  threadId: string;
  runId: string;
  spaceId: string;
  aiModel: string;
}

export async function buildConversationHistory(
  deps: ConversationHistoryDeps,
): Promise<AgentMessage[]> {
  const { db: dbBinding, env, threadId, runId, spaceId, aiModel } = deps;
  const db = getDb(dbBinding);
  const startedAt = Date.now();

  let threadSummary: string | null = null;
  let threadKeyPointsJson = "[]";

  const thread = await db
    .select({
      accountId: threads.accountId,
      summary: threads.summary,
      keyPoints: threads.keyPoints,
    })
    .from(threads)
    .where(eq(threads.id, threadId))
    .get();

  if (thread) {
    threadSummary = thread.summary ?? null;
    threadKeyPointsJson = thread.keyPoints || "[]";
  }

  const tokenBudget = resolveHistoryTokenBudget(
    aiModel,
    env.MODEL_CONTEXT_WINDOWS,
  );

  // Fetch recent messages (generous upper bound; trimmed by token budget below)
  const MAX_FETCH = 500;
  // Keep this as a correlated query builder: a flat SQL selection expression
  // loses column qualifiers in Drizzle's single-table selection rendering.
  const terminalWitness = db.select({ id: runs.id }).from(runs).where(and(
    eq(runs.threadId, messages.threadId),
    eq(runs.accountId, thread?.accountId ?? ""),
    sql`${runs.status} IN ('completed', 'failed')`,
    sql`${runs.transcriptSequenceStart} IS NOT NULL`,
    sql`${messages.sequence} >= ${runs.transcriptSequenceStart}`,
    sql`${runs.completionKey} = 'agent-complete:' || substr(${messages.id}, 14, 64)`,
    sql`${messages.id} = 'msg_terminal_' || substr(${runs.completionKey}, 16)
      || '_' || (${messages.sequence} - ${runs.transcriptSequenceStart})`,
  ));
  const rows = await db
    .select({
      id: messages.id,
      role: messages.role,
      content: messages.content,
      r2Key: messages.r2Key,
      toolCalls: messages.toolCalls,
      toolCallId: messages.toolCallId,
      metadata: messages.metadata,
      sequence: messages.sequence,
      terminalWitness: sql<number>`CASE WHEN EXISTS ${terminalWitness} THEN 1 ELSE 0 END`,
    })
    .from(messages)
    .where(eq(messages.threadId, threadId))
    .orderBy(desc(messages.sequence))
    .limit(MAX_FETCH)
    .all();

  rows.reverse(); // chronological

  // Hydrate offloaded message payloads from object store (best-effort).
  if (env.TAKOS_OFFLOAD) {
    const bucket = env.TAKOS_OFFLOAD;
    for (
      const batch of hydrateMessageBatches(bucket, rows, threadId, (idx, persisted) => {
        rows[idx].content = persisted.content;
        rows[idx].toolCalls = persisted.tool_calls;
        rows[idx].toolCallId = persisted.tool_call_id;
        rows[idx].metadata = persisted.metadata;
      })
    ) {
      await batch;
    }
  }

  const {
    agentMessages,
    recentMessageCount,
    lastUserQuery,
    oldestRecentSequence,
    excludeSequences,
  } = projectConversationHistory(rows, tokenBudget);

  let retrieved: Awaited<ReturnType<typeof queryRelevantThreadMessages>> = [];
  try {
    retrieved = await queryRelevantThreadMessages({
      env,
      spaceId,
      threadId,
      query: lastUserQuery,
      topK: THREAD_RETRIEVAL_TOP_K,
      minScore: THREAD_RETRIEVAL_MIN_SCORE,
      beforeSequence: oldestRecentSequence,
      excludeSequences,
    });
  } catch (err) {
    logWarn(`Vector search failed for thread ${threadId}`, {
      module: "thread_context",
      detail: err,
    });
  }

  const contextMsg = buildThreadContextMessage({
    summary: threadSummary,
    keyPointsJson: threadKeyPointsJson,
    retrieved,
    maxChars: THREAD_CONTEXT_MAX_CHARS,
  });
  if (contextMsg) {
    agentMessages.unshift(contextMsg);
  }

  // For sub-agent runs: prefer the structured delegation packet over broad parent history inheritance.
  try {
    const runRow = await db
      .select({
        parentRunId: runs.parentRunId,
        input: runs.input,
      })
      .from(runs)
      .where(eq(runs.id, runId))
      .get();
    if (runRow?.parentRunId) {
      const delegationPacket = getDelegationPacketFromRunInput(runRow.input);
      if (delegationPacket) {
        agentMessages.unshift(buildDelegationSystemMessage(delegationPacket));
        agentMessages.push(buildDelegationUserMessage(delegationPacket));
      } else {
        const parsed = safeJsonParseOrDefault<
          Record<string, unknown> | unknown
        >(runRow.input || "{}", {});
        const task =
          parsed && typeof parsed === "object" && !Array.isArray(parsed)
            ? (parsed as Record<string, unknown>).task
            : null;
        if (typeof task === "string" && task.trim()) {
          agentMessages.push({
            role: "user",
            content:
              `[Delegated sub-task from parent agent (run: ${runRow.parentRunId})]\n\n` +
              task.trim(),
          });
        }
      }
    }
  } catch (err) {
    // Non-fatal: if we can't inject the task, the sub-agent still has the thread context
    logWarn(`Failed to inject task for run ${runId}`, {
      module: "sub_agent",
      detail: err,
    });
  }

  // Lightweight benchmark log (helps validate context optimization in production logs).
  try {
    let chars = 0;
    for (const msg of agentMessages) {
      chars += (msg.content || "").length;
      if (msg.tool_calls) {
        chars += JSON.stringify(msg.tool_calls).length;
      }
    }
    const estTokens = Math.ceil(chars / 4);
    const elapsedMs = Date.now() - startedAt;
    logInfo(
      `built thread=${threadId} model=${aiModel} budget=${tokenBudget} ` +
        `fetched=${rows.length} used=${recentMessageCount} retrieved=${retrieved.length} estTokens=${estTokens} ms=${elapsedMs}`,
      { module: "thread_context" },
    );
  } catch {
    // ignore
  }

  return agentMessages;
}
