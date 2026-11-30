/** Agent startup context reads; tenant-scoped reads use the token-bound Run. */

import { getDb } from "../../infra/db/index.ts";
import { runs } from "../../infra/db/schema.ts";
import { eq } from "drizzle-orm";
import { logError, logWarn } from "../../shared/utils/logger.ts";
import type { AgentMessage } from "../../application/services/agent/agent-models.ts";
import { buildConversationHistory } from "../../application/services/agent/runner-history.ts";
import { getAgentConfig } from "../../application/services/agent/runner-config.ts";
import {
  buildSkillResolutionContext,
  resolveSkillPlanForRun,
} from "../../application/services/agent/skills.ts";
import { listDetailedSkillContext } from "../../application/services/source/skills.ts";
import { listSkillTemplates } from "../../application/services/skills/skill-templates.ts";
import { listMcpServers } from "../../application/services/platform/mcp.ts";
import type { Env } from "../../shared/types/index.ts";
import { classifyProxyError, err, ok } from "./executor-utils.ts";

/**
 * Resolve the agent runtime config for a run.
 *
 * The takos-agent wrapper reads this once while starting a run. It carries only
 * Worker-owned prompt policy and the engine graph/tool-round budgets plus
 * temperature; the separate tool-catalog RPC is the sole tool authority.
 */
export async function handleRunConfig(
  body: Record<string, unknown>,
  env: Env,
): Promise<Response> {
  const runId = typeof body.runId === "string" ? body.runId : null;
  const explicitAgentType =
    typeof body.agentType === "string" ? body.agentType : null;

  let agentType = explicitAgentType;
  if (!agentType && runId) {
    try {
      const db = getDb(env.DB);
      const run = await db
        .select({ agentType: runs.agentType })
        .from(runs)
        .where(eq(runs.id, runId))
        .get();
      agentType = run?.agentType ?? null;
    } catch (e) {
      logWarn("Failed to look up run agentType", {
        module: "executor-host",
        detail: e,
      });
    }
  }

  const config = getAgentConfig(agentType ?? "default", env);
  return ok({
    agentType: config.type,
    systemPrompt: config.systemPrompt,
    maxGraphSteps: config.maxGraphSteps ?? null,
    maxToolRounds: config.maxToolRounds ?? null,
    temperature: config.temperature ?? null,
  });
}

/**
 * Resolve the authoritative tenant + thread for a control RPC from the
 * token-bound run, never from caller-supplied body fields. executor-host
 * overwrites body.runId with the verified per-run proxy token, so runId is
 * trustworthy; the run row is the authority for accountId/threadId. This blocks
 * a compromised container from setting threadId/spaceId to a victim tenant's.
 */
export async function resolveRunThreadTenant(
  env: Env,
  runId: string,
): Promise<{ spaceId: string; threadId: string } | null> {
  const run = await getDb(env.DB)
    .select({
      accountId: runs.accountId,
      threadId: runs.threadId,
    })
    .from(runs)
    .where(eq(runs.id, runId))
    .get();
  if (!run || !run.threadId) return null;
  return { spaceId: run.accountId, threadId: run.threadId };
}

export async function handleConversationHistory(
  body: Record<string, unknown>,
  env: Env,
): Promise<Response> {
  const { runId, aiModel } = body as {
    runId?: string;
    aiModel?: string;
  };
  if (!runId || !aiModel) {
    return err("Missing runId or aiModel", 400);
  }

  const tenant = await resolveRunThreadTenant(env, runId);
  if (!tenant) return err("Run not found", 404);
  const { spaceId, threadId } = tenant;

  try {
    const history = await buildConversationHistory({
      db: env.DB,
      env,
      threadId,
      runId,
      spaceId,
      aiModel,
    });
    return ok({ history });
  } catch (e: unknown) {
    logError("Conversation history RPC error", e, { module: "executor-host" });
    const classified = classifyProxyError(e);
    return err(classified.message, classified.status);
  }
}

export async function handleSkillPlan(
  body: Record<string, unknown>,
  env: Env,
): Promise<Response> {
  const { runId, agentType, history, availableToolNames } = body as {
    runId?: string;
    agentType?: string;
    history?: AgentMessage[];
    availableToolNames?: string[];
  };
  if (
    !runId ||
    !agentType ||
    !Array.isArray(history) ||
    !Array.isArray(availableToolNames)
  ) {
    return err("Missing runId, agentType, history, or availableToolNames", 400);
  }

  const tenant = await resolveRunThreadTenant(env, runId);
  if (!tenant) return err("Run not found", 404);
  const { spaceId, threadId } = tenant;

  try {
    const result = await resolveSkillPlanForRun(env.DB, {
      runId,
      threadId,
      spaceId,
      agentType,
      history,
      availableToolNames,
    });
    return ok(result);
  } catch (e: unknown) {
    logError("Skill plan RPC error", e, { module: "executor-host" });
    const classified = classifyProxyError(e);
    return err(classified.message, classified.status);
  }
}

export async function handleSkillCatalog(
  body: Record<string, unknown>,
  env: Env,
): Promise<Response> {
  const { runId, agentType, history, availableToolNames } = body as {
    runId?: string;
    agentType?: string;
    history?: AgentMessage[];
    availableToolNames?: string[];
  };
  if (
    !runId ||
    !agentType ||
    !Array.isArray(history) ||
    !Array.isArray(availableToolNames)
  ) {
    return err("Missing runId, agentType, history, or availableToolNames", 400);
  }

  const tenant = await resolveRunThreadTenant(env, runId);
  if (!tenant) return err("Run not found", 404);
  const { spaceId, threadId } = tenant;

  try {
    const resolutionContext = await buildSkillResolutionContext(
      env.DB,
      {
        threadId,
        runId,
        spaceId,
      },
      {
        type: agentType,
        systemPrompt: "",
      },
      history,
    );
    const localeSamples = [
      ...(resolutionContext.conversation ?? []),
      resolutionContext.threadTitle ?? "",
      resolutionContext.threadSummary ?? "",
      ...(resolutionContext.threadKeyPoints ?? []).slice(0, 8),
    ].filter(Boolean);
    const preferredLocale =
      typeof resolutionContext.runInput?.skill_locale === "string"
        ? resolutionContext.runInput.skill_locale
        : typeof resolutionContext.runInput?.locale === "string"
          ? resolutionContext.runInput.locale
          : (resolutionContext.preferredLocale ??
            resolutionContext.spaceLocale ??
            (typeof resolutionContext.runInput?.accept_language === "string"
              ? resolutionContext.runInput.accept_language
              : null));

    const catalog = await listDetailedSkillContext(
      env.DB,
      spaceId,
      {
        preferredLocale,
        acceptLanguage: resolutionContext.acceptLanguage,
        textSamples: localeSamples,
      },
      availableToolNames,
    );
    return ok({
      locale: catalog.locale,
      skills: catalog.skills,
      resolutionContext,
    });
  } catch (e: unknown) {
    logError("Skill catalog RPC error", e, { module: "executor-host" });
    const classified = classifyProxyError(e);
    return err(classified.message, classified.status);
  }
}

export async function handleSkillRuntimeContext(
  body: Record<string, unknown>,
  env: Env,
): Promise<Response> {
  const { runId, agentType, history, availableToolNames } = body as {
    runId?: string;
    agentType?: string;
    history?: AgentMessage[];
    availableToolNames?: string[];
  };
  if (!runId || !agentType || !Array.isArray(history)) {
    return err("Missing runId, agentType, or history", 400);
  }

  const tenant = await resolveRunThreadTenant(env, runId);
  if (!tenant) return err("Run not found", 404);
  const { spaceId, threadId } = tenant;

  try {
    const resolutionContext = await buildSkillResolutionContext(
      env.DB,
      {
        threadId,
        runId,
        spaceId,
      },
      {
        type: agentType,
        systemPrompt: "",
      },
      history,
    );
    const [plan, mcpServers] = await Promise.all([
      resolveSkillPlanForRun(env.DB, {
        runId,
        threadId,
        spaceId,
        agentType,
        history,
        availableToolNames: Array.isArray(availableToolNames)
          ? availableToolNames
          : [],
      }),
      listMcpServers(env.DB, spaceId),
    ]);
    const managedSkills = plan.activatedSkills.filter(
      (skill) => skill.source === "managed",
    );
    const customSkills = plan.activatedSkills.filter(
      (skill) => skill.source === "custom",
    );

    return ok({
      locale: plan.skillLocale,
      resolutionContext,
      skills: plan.activatedSkills,
      managedSkills,
      customSkills,
      availableMcpServerNames: mcpServers
        .filter((server) => server.enabled)
        .map((server) => server.name),
      availableTemplateIds: listSkillTemplates().map((template) => template.id),
    });
  } catch (e: unknown) {
    logError("Skill runtime context RPC error", e, { module: "executor-host" });
    const classified = classifyProxyError(e);
    return err(classified.message, classified.status);
  }
}
