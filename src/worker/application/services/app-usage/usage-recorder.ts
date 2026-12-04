import { eq } from "drizzle-orm";
import { getDb, runs } from "../../../infra/db/index.ts";
import type { Env } from "../../../shared/types/index.ts";
import { safeJsonParseOrDefault } from "../../../shared/utils/index.ts";
import { logError, logWarn } from "../../../shared/utils/logger.ts";
import { getUsageEventsFromR2 } from "../offload/usage-events.ts";
import { APP_USAGE_METER_TYPES, type AppUsageMeterType } from "./usage-types.ts";
import { recordAppUsage } from "./usage-event-writer.ts";

export { recordAppUsage };

function isAppUsageMeterType(value: string): value is AppUsageMeterType {
  return (APP_USAGE_METER_TYPES as readonly string[]).includes(value);
}

export async function recordRunUsageBatch(
  env: Env,
  runId: string,
): Promise<void> {
  const db = getDb(env.DB);
  const run = await db
    .select({ usage: runs.usage, accountId: runs.accountId })
    .from(runs)
    .where(eq(runs.id, runId))
    .get();

  if (!run?.accountId) return;

  const aggregated = new Map<AppUsageMeterType, number>();
  const usage = safeJsonParseOrDefault<
    { inputTokens?: number; outputTokens?: number }
  >(run.usage, {});
  const inputK = (usage.inputTokens ?? 0) / 1000;
  const outputK = (usage.outputTokens ?? 0) / 1000;
  if (inputK > 0) aggregated.set("llm_tokens_input", inputK);
  if (outputK > 0) aggregated.set("llm_tokens_output", outputK);

  if (env.TAKOS_OFFLOAD) {
    try {
      const raw = await getUsageEventsFromR2(env.TAKOS_OFFLOAD, runId, {
        maxEvents: 50_000,
      });
      for (const ev of raw) {
        if (!isAppUsageMeterType(ev.meter_type)) continue;
        const units = typeof ev.units === "number" ? ev.units : NaN;
        if (!Number.isFinite(units) || units <= 0) continue;
        aggregated.set(
          ev.meter_type,
          (aggregated.get(ev.meter_type) ?? 0) + units,
        );
      }
    } catch (err) {
      logWarn("[USAGE] Failed to read raw usage events from object store", {
        action: "recordRunUsageBatch",
        runId,
        errorValue: err instanceof Error ? err.message : String(err),
      });
    }
  }

  for (const [meterType, units] of aggregated.entries()) {
    try {
      await recordAppUsage(env.DB, {
        ownerAccountId: run.accountId,
        spaceId: run.accountId,
        meterType,
        units,
        referenceId: runId,
        referenceType: "run",
        idempotencyKey: `run:${runId}:${meterType}`,
      });
    } catch (err) {
      logError("[USAGE] recordAppUsage failed", err, {
        action: "recordRunUsageBatch",
        runId,
        meterType,
      });
    }
  }
}
