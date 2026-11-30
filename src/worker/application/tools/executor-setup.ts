import type { ToolContext } from "./tool-definitions.ts";
import type { Env } from "../../shared/types/index.ts";
import type {
  ObjectStoreBinding,
  SqlDatabaseBinding,
} from "../../shared/types/bindings.ts";
import { createToolResolver, type ToolResolverOptions } from "./resolver.ts";
import { resolveAllowedCapabilities } from "../services/platform/capabilities.ts";
import { ToolExecutor } from "./executor.ts";
import { buildPerRunCapabilityRegistry } from "./executor-utils.ts";
import type { CapabilityDescriptor } from "./capability-types.ts";
import type { ToolDefinition } from "./tool-definitions.ts";

export function collectSideEffectToolNames(
  tools: readonly Pick<ToolDefinition, "name" | "side_effects">[],
): string[] {
  return tools
    .filter((tool) => tool.side_effects === true)
    .map((tool) => tool.name);
}

export async function createToolExecutor(
  env: Env,
  db: SqlDatabaseBinding,
  storage: ObjectStoreBinding | undefined,
  spaceId: string,
  threadId: string,
  runId: string,
  userId: string,
  loadExtraDescriptors: (
    db: SqlDatabaseBinding,
    spaceId: string,
  ) => Promise<CapabilityDescriptor[]>,
  options?: ToolResolverOptions,
  toolExecutionTimeoutMs?: number,
  runAbortSignal?: AbortSignal,
): Promise<ToolExecutor> {
  const { ctx, allowed } = await resolveAllowedCapabilities({
    db,
    spaceId,
    userId,
  });

  const resolver = await createToolResolver(db, spaceId, env, {
    ...options,
    mcpExposureContext: {
      toolPolicyTier: ctx.toolPolicyTier,
      capabilities: Array.from(allowed),
    },
  });

  const context: ToolContext = {
    spaceId,
    threadId,
    runId,
    userId,
    toolPolicyTier: ctx.toolPolicyTier,
    capabilities: Array.from(allowed),
    env,
    db,
    storage,
    abortSignal: runAbortSignal,
  };

  const executor = new ToolExecutor(
    resolver,
    context,
    undefined,
    toolExecutionTimeoutMs,
  );
  // Activate the in-run idempotency guard for side-effecting tools: register the
  // set of tool names whose definition declares `side_effects: true`. Combined
  // with `this.db` (set from context in the ToolExecutor constructor), this makes
  // duplicate side-effect calls within a run return the prior result / reject an
  // in-progress duplicate instead of re-provisioning/re-deploying.
  executor.setSideEffectTools(
    collectSideEffectToolNames(resolver.getAvailableTools()),
  );
  context.capabilityRegistry = buildPerRunCapabilityRegistry(
    executor,
    await loadExtraDescriptors(db, spaceId),
  );
  context._toolExecutor = executor;

  return executor;
}
