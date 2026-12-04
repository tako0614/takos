import { sql } from "drizzle-orm";
import {
  appUsageEvents,
  appUsageRollups,
  getDb,
  type Database,
} from "../../../infra/db/index.ts";
import type { SqlDatabaseBinding } from "../../../shared/types/bindings.ts";
import { generateId } from "../../../shared/utils/index.ts";
import type { AppUsageRecordInput, AppUsageRecordResult } from "./usage-types.ts";

type AppUsageDb = SqlDatabaseBinding | Database;

function getCurrentPeriodStart(): string {
  const now = new Date();
  const year = now.getUTCFullYear();
  const month = String(now.getUTCMonth() + 1).padStart(2, "0");
  return `${year}-${month}-01`;
}

export async function recordAppUsage(
  d1: AppUsageDb,
  input: AppUsageRecordInput,
): Promise<AppUsageRecordResult> {
  if (!Number.isFinite(input.units) || input.units <= 0) {
    return { success: true, applied: false, eventId: "" };
  }

  const db = getDb(d1);
  const eventId = generateId();
  const now = new Date().toISOString();
  const metadataJson = input.metadata ? JSON.stringify(input.metadata) : "{}";
  const scopeType = input.spaceId ? "space" : "account";
  const scopeId = input.spaceId ?? input.ownerAccountId;
  let applied = true;

  if (input.idempotencyKey) {
    const inserted = await db.insert(appUsageEvents)
      .values({
        id: eventId,
        idempotencyKey: input.idempotencyKey,
        ownerAccountId: input.ownerAccountId,
        scopeType,
        spaceId: input.spaceId ?? null,
        meterType: input.meterType,
        units: input.units,
        referenceId: input.referenceId ?? null,
        referenceType: input.referenceType ?? null,
        metadata: metadataJson,
        createdAt: now,
      })
      .onConflictDoNothing()
      .returning({ id: appUsageEvents.id });
    applied = inserted.length > 0;
  } else {
    await db.insert(appUsageEvents).values({
      id: eventId,
      ownerAccountId: input.ownerAccountId,
      scopeType,
      spaceId: input.spaceId ?? null,
      meterType: input.meterType,
      units: input.units,
      referenceId: input.referenceId ?? null,
      referenceType: input.referenceType ?? null,
      metadata: metadataJson,
      createdAt: now,
    });
  }

  if (applied) {
    const periodStart = getCurrentPeriodStart();
    await db.insert(appUsageRollups)
      .values({
        id: generateId(),
        ownerAccountId: input.ownerAccountId,
        scopeType,
        scopeId,
        spaceId: input.spaceId ?? null,
        meterType: input.meterType,
        periodStart,
        units: input.units,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [
          appUsageRollups.ownerAccountId,
          appUsageRollups.scopeType,
          appUsageRollups.scopeId,
          appUsageRollups.meterType,
          appUsageRollups.periodStart,
        ],
        set: {
          units: sql`${appUsageRollups.units} + ${input.units}`,
          updatedAt: now,
        },
      });
  }

  return { success: true, applied, eventId: applied ? eventId : "" };
}
