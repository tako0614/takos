import { and, asc, eq, isNull, lte, or } from "drizzle-orm";

import { featuredAppPreinstallJobs } from "../../../../infra/db/index.ts";
import { affectedRowCount } from "../../../../shared/utils/affected-row-count.ts";
import type {
  FeaturedAppCatalogEntry,
  FeaturedAppCatalogEnv,
  FeaturedAppInstallConfig,
  FeaturedAppPreinstallJobRow,
  FeaturedAppPreinstallJobStatus,
  FeaturedAppPreinstallJobSummary,
  FeaturedAppPreinstallJobsStatus,
} from "./featured-app-catalog-types.ts";
import {
  assertUniqueEntries,
  cloneEntries,
  normalizeEntry,
} from "./featured-app-validation.ts";
import {
  FEATURED_APP_PREINSTALL_LEASE_MS,
  FEATURED_APP_PREINSTALL_MAX_ATTEMPTS,
  featuredAppCatalogDeps,
  FeaturedAppCatalogInvalidError,
  FeaturedAppPreinstallConflictError,
  isFeaturedAppCatalogInvalidError,
  normalizePreinstallJobStatus,
  readDefaults,
  runDbStatement,
} from "./featured-app-catalog-internal.ts";
import {
  resolveFeaturedAppCatalogForBootstrap,
  resolveFeaturedAppInstallConfig,
} from "./featured-app-resolution.ts";
import {
  applyInstallableAppCapsule,
  planInstallableAppCapsule,
} from "../installable-apps/index.ts";

function nextRetryAt(timestamp: string, attempts: number): string {
  const base = Date.parse(timestamp);
  const baseMs = Number.isFinite(base) ? base : Date.now();
  const delayMinutes = Math.min(
    60,
    Math.max(1, 2 ** Math.max(0, attempts - 1)),
  );
  return new Date(baseMs + delayMinutes * 60_000).toISOString();
}

function staleLeaseBefore(timestamp: string, leaseMs: number): string {
  const base = Date.parse(timestamp);
  const baseMs = Number.isFinite(base) ? base : Date.now();
  return new Date(baseMs - leaseMs).toISOString();
}

function featuredAppPreinstallJobId(spaceId: string): string {
  return `featured-app-preinstall:${spaceId}`;
}

function serializePreinstallCatalog(
  entries: FeaturedAppCatalogEntry[],
): string {
  return JSON.stringify(cloneEntries(entries));
}

function parsePreinstallCatalog(
  value: string | null | undefined,
): FeaturedAppCatalogEntry[] | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!Array.isArray(parsed)) return null;
    return assertUniqueEntries(
      parsed.map((entry) =>
        normalizeEntry(entry, {
          preinstall: true,
          ref: "main",
          refFromEnv: false,
          refType: "branch",
        }),
      ),
    );
  } catch {
    return null;
  }
}

async function resolvePreinstallPlanForJob(
  env: FeaturedAppCatalogEnv,
  row: FeaturedAppPreinstallJobRow,
): Promise<FeaturedAppPreinstallPlan> {
  const stored = parsePreinstallCatalog(row.catalogJson);
  if (stored) {
    return {
      entries: stored.filter((entry) => entry.preinstall),
      refreshed: false,
    };
  }
  const entries = (await resolveFeaturedAppCatalogForBootstrap(env)).filter(
    (entry) => entry.preinstall,
  );
  return { entries, refreshed: true };
}

function hasKnownAffectedRowField(result: unknown): boolean {
  if (!result || typeof result !== "object") return false;
  const record = result as {
    changes?: unknown;
    rowsAffected?: unknown;
    meta?: { changes?: unknown } | null;
  };
  return (
    typeof record.meta?.changes === "number" ||
    typeof record.changes === "number" ||
    typeof record.rowsAffected === "number"
  );
}

function updateChanged(result: unknown): boolean {
  // When the driver does not surface any recognizable affected-row count we
  // assume the update touched a row (defensive default for unknown shapes).
  if (!hasKnownAffectedRowField(result)) return true;
  return affectedRowCount(result) > 0;
}

function readExpectedGuard(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("featured app PlanRun response is missing expected guard");
  }
  const expected = (value as Record<string, unknown>).expected;
  if (!expected || typeof expected !== "object" || Array.isArray(expected)) {
    throw new Error("featured app PlanRun response is missing expected guard");
  }
  return expected as Record<string, unknown>;
}

function hasFeaturedAppVariables(entry: FeaturedAppCatalogEntry): boolean {
  return Boolean(entry.variables && Object.keys(entry.variables).length > 0);
}

/**
 * Background-only operator automation. Interactive Capsule HTTP routes use
 * delegated Accounts OAuth and must not call this static-token seam.
 */
export async function applyFeaturedAppInstallation(
  entry: FeaturedAppCatalogEntry,
  config: FeaturedAppInstallConfig,
  params: {
    mode?: string;
    /** Durable job/install identity reused when the worker retries. */
    idempotencyKey?: string;
  },
): Promise<unknown> {
  const clientConfig = {
    controlUrl: config.controlUrl,
    token: config.token,
    fetch: featuredAppCatalogDeps.fetch,
  };
  const plan = await planInstallableAppCapsule(
    {
      workspaceId: config.workspaceId,
      appId: entry.appId ?? entry.name,
      gitUrl: entry.repositoryUrl,
      ref: entry.ref,
      ...(params.idempotencyKey
        ? { idempotencyKey: params.idempotencyKey }
        : {}),
      ...(entry.modulePath ? { modulePath: entry.modulePath } : {}),
      ...(hasFeaturedAppVariables(entry) ? { variables: entry.variables } : {}),
    },
    clientConfig,
  ).catch((error) => {
    throw new Error(
      `featured app canonical Capsule plan failed for ${entry.name}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  });
  if (plan.status >= 400) {
    throw new Error(
      `featured app canonical Capsule plan failed for ${entry.name}: HTTP ${plan.status}`,
    );
  }
  const expected = readExpectedGuard(plan.body);
  const applied = await applyInstallableAppCapsule(
    {
      workspaceId: config.workspaceId,
      expected,
    },
    clientConfig,
  );
  if (applied.status >= 400) {
    throw new Error(
      `featured app canonical Capsule apply failed for ${entry.name}: HTTP ${applied.status}`,
    );
  }
  return {
    ...applied.body,
    capsule:
      plan.body && typeof plan.body.capsule === "object"
        ? plan.body.capsule
        : null,
  };
}

interface FeaturedAppPreinstallResult {
  entries: FeaturedAppCatalogEntry[];
}

interface FeaturedAppPreinstallPlan {
  entries: FeaturedAppCatalogEntry[];
  refreshed: boolean;
}

async function preinstallFeaturedAppsForSpaceDetailed(
  env: FeaturedAppCatalogEnv,
  params: {
    spaceId: string;
    /** Durable preinstall job id; used to fence retries for every entry. */
    jobId?: string;
    createdByAccountId?: string;
    subject?: string;
    timestamp?: string;
    entries?: FeaturedAppCatalogEntry[];
  },
): Promise<FeaturedAppPreinstallResult> {
  const entries =
    params.entries ??
    (await resolveFeaturedAppCatalogForBootstrap(env)).filter(
      (entry) => entry.preinstall,
    );
  if (entries.length === 0) {
    return {
      entries: [],
    };
  }

  const installed: FeaturedAppCatalogEntry[] = [];
  const installConfig = resolveFeaturedAppInstallConfig(env);
  if (!installConfig) {
    throw new FeaturedAppCatalogInvalidError(
      "Featured app preinstall requires Capsule install API config",
    );
  }

  for (const entry of entries) {
    const entryKey = entry.appId ?? entry.name;
    const idempotencyKey = `${params.jobId ?? featuredAppPreinstallJobId(params.spaceId)}:${entryKey}`;
    await applyFeaturedAppInstallation(entry, installConfig, {
      ...(installConfig.mode ? { mode: installConfig.mode } : {}),
      idempotencyKey,
    });
    installed.push(entry);
  }

  return {
    entries: installed,
  };
}

export async function preinstallFeaturedAppsForSpace(
  env: FeaturedAppCatalogEnv,
  params: {
    spaceId: string;
    createdByAccountId?: string;
    subject?: string;
    timestamp?: string;
  },
): Promise<FeaturedAppCatalogEntry[]> {
  if (!readDefaults(env).preinstall) return [];
  const result = await preinstallFeaturedAppsForSpaceDetailed(env, params);
  return result.entries;
}

export async function enqueueFeaturedAppPreinstallJob(
  env: FeaturedAppCatalogEnv,
  params: {
    spaceId: string;
    createdByAccountId?: string;
    timestamp?: string;
  },
): Promise<string | null> {
  const db = featuredAppCatalogDeps.getDb(env.DB);
  const timestamp = params.timestamp ?? new Date().toISOString();
  const id = featuredAppPreinstallJobId(params.spaceId);
  let status: FeaturedAppPreinstallJobStatus = "queued";
  const catalogJson: string | null = null;
  let lastError: string | null = null;
  let nextAttemptAt: string | null = timestamp;

  try {
    const defaults = readDefaults(env);
    if (!defaults.preinstall) return null;
  } catch (error) {
    if (!isFeaturedAppCatalogInvalidError(error)) throw error;
    status = "blocked_by_config";
    lastError = error instanceof Error ? error.message : String(error);
    nextAttemptAt = nextRetryAt(timestamp, 1);
  }

  await runDbStatement(
    db
      .insert(featuredAppPreinstallJobs)
      .values({
        id,
        spaceId: params.spaceId,
        createdByAccountId: params.createdByAccountId ?? null,
        status,
        attempts: 0,
        nextAttemptAt,
        lockedAt: null,
        lastError,
        catalogJson,
        expectedGroupIdsJson: null,
        applyQueuedAt: null,
        createdAt: timestamp,
        updatedAt: timestamp,
      })
      .onConflictDoNothing({
        target: featuredAppPreinstallJobs.id,
      }),
  );
  return id;
}

function duePreinstallJobs(
  rows: FeaturedAppPreinstallJobRow[],
  timestamp: string,
  leaseMs: number,
): FeaturedAppPreinstallJobRow[] {
  const staleBefore = staleLeaseBefore(timestamp, leaseMs);
  return rows.filter((row) => {
    const status = normalizePreinstallJobStatus(row.status);
    if (
      status === "queued" ||
      status === "blocked_by_config" ||
      status === "paused_by_operator"
    ) {
      return !row.nextAttemptAt || row.nextAttemptAt <= timestamp;
    }
    if (status === "in_progress") {
      return Boolean(row.lockedAt && row.lockedAt <= staleBefore);
    }
    return false;
  });
}

async function claimFeaturedAppPreinstallJob(
  db: ReturnType<typeof featuredAppCatalogDeps.getDb>,
  row: FeaturedAppPreinstallJobRow,
  params: { attempts: number; timestamp: string },
): Promise<boolean> {
  const status = normalizePreinstallJobStatus(row.status);
  const lockedAtPredicate = row.lockedAt
    ? eq(featuredAppPreinstallJobs.lockedAt, row.lockedAt)
    : isNull(featuredAppPreinstallJobs.lockedAt);
  const result = await db
    .update(featuredAppPreinstallJobs)
    .set({
      status: "in_progress",
      attempts: params.attempts,
      lockedAt: params.timestamp,
      updatedAt: params.timestamp,
    })
    .where(
      and(
        eq(featuredAppPreinstallJobs.id, row.id),
        eq(featuredAppPreinstallJobs.status, status),
        lockedAtPredicate,
      ),
    )
    .run();
  return updateChanged(result);
}

export async function processFeaturedAppPreinstallJobs(
  env: FeaturedAppCatalogEnv,
  options: {
    limit?: number;
    spaceId?: string;
    timestamp?: string;
    maxAttempts?: number;
    leaseMs?: number;
  } = {},
): Promise<FeaturedAppPreinstallJobSummary> {
  const db = featuredAppCatalogDeps.getDb(env.DB);
  const timestamp = options.timestamp ?? new Date().toISOString();
  const limit = Math.max(1, options.limit ?? 10);
  const leaseMs = Math.max(
    1,
    options.leaseMs ?? FEATURED_APP_PREINSTALL_LEASE_MS,
  );
  const staleBefore = staleLeaseBefore(timestamp, leaseMs);
  const maxAttempts = Math.max(
    1,
    options.maxAttempts ?? FEATURED_APP_PREINSTALL_MAX_ATTEMPTS,
  );
  const summary: FeaturedAppPreinstallJobSummary = {
    scanned: 0,
    processed: 0,
    completed: 0,
    blocked: 0,
    paused: 0,
    requeued: 0,
    failed: 0,
  };

  const duePredicate = or(
    and(
      eq(featuredAppPreinstallJobs.status, "queued"),
      or(
        isNull(featuredAppPreinstallJobs.nextAttemptAt),
        lte(featuredAppPreinstallJobs.nextAttemptAt, timestamp),
      ),
    ),
    and(
      eq(featuredAppPreinstallJobs.status, "blocked_by_config"),
      or(
        isNull(featuredAppPreinstallJobs.nextAttemptAt),
        lte(featuredAppPreinstallJobs.nextAttemptAt, timestamp),
      ),
    ),
    and(
      eq(featuredAppPreinstallJobs.status, "paused_by_operator"),
      or(
        isNull(featuredAppPreinstallJobs.nextAttemptAt),
        lte(featuredAppPreinstallJobs.nextAttemptAt, timestamp),
      ),
    ),
    and(
      eq(featuredAppPreinstallJobs.status, "in_progress"),
      lte(featuredAppPreinstallJobs.lockedAt, staleBefore),
    ),
  );
  const wherePredicate = options.spaceId
    ? and(duePredicate, eq(featuredAppPreinstallJobs.spaceId, options.spaceId))
    : duePredicate;
  const rows = await db
    .select()
    .from(featuredAppPreinstallJobs)
    .where(wherePredicate)
    .orderBy(
      asc(featuredAppPreinstallJobs.nextAttemptAt),
      asc(featuredAppPreinstallJobs.createdAt),
    )
    .limit(limit)
    .all();
  summary.scanned = rows.length;

  for (const row of duePreinstallJobs(rows, timestamp, leaseMs)) {
    const attempts = row.attempts + 1;
    const claimed = await claimFeaturedAppPreinstallJob(db, row, {
      attempts,
      timestamp,
    });
    if (!claimed) continue;
    summary.processed += 1;

    try {
      const defaults = readDefaults(env);
      if (!defaults.preinstall) {
        await db
          .update(featuredAppPreinstallJobs)
          .set({
            status: "paused_by_operator",
            nextAttemptAt: nextRetryAt(timestamp, attempts),
            lockedAt: null,
            lastError: "featured app preinstall is disabled by operator",
            applyQueuedAt: null,
            updatedAt: new Date().toISOString(),
          })
          .where(eq(featuredAppPreinstallJobs.id, row.id))
          .run();
        summary.paused += 1;
        continue;
      }
      const plan = await resolvePreinstallPlanForJob(env, row);
      await preinstallFeaturedAppsForSpaceDetailed(env, {
        spaceId: row.spaceId,
        jobId: row.id,
        createdByAccountId: row.createdByAccountId ?? undefined,
        timestamp,
        entries: plan.entries,
      });
      await db
        .update(featuredAppPreinstallJobs)
        .set({
          status: "completed",
          nextAttemptAt: null,
          lockedAt: null,
          lastError: null,
          catalogJson: plan.refreshed
            ? serializePreinstallCatalog(plan.entries)
            : row.catalogJson,
          expectedGroupIdsJson: null,
          applyQueuedAt: null,
          updatedAt: new Date().toISOString(),
        })
        .where(eq(featuredAppPreinstallJobs.id, row.id))
        .run();
      summary.completed += 1;
    } catch (error) {
      const lastError = error instanceof Error ? error.message : String(error);
      const blockedByConfig = isFeaturedAppCatalogInvalidError(error);
      const terminal =
        error instanceof FeaturedAppPreinstallConflictError ||
        (!blockedByConfig && attempts >= maxAttempts);
      await db
        .update(featuredAppPreinstallJobs)
        .set({
          status: blockedByConfig
            ? "blocked_by_config"
            : terminal
              ? "failed"
              : "queued",
          nextAttemptAt: terminal ? null : nextRetryAt(timestamp, attempts),
          lockedAt: null,
          lastError,
          applyQueuedAt: null,
          ...(blockedByConfig
            ? {
                catalogJson: null,
                expectedGroupIdsJson: null,
              }
            : {}),
          updatedAt: new Date().toISOString(),
        })
        .where(eq(featuredAppPreinstallJobs.id, row.id))
        .run();
      if (blockedByConfig) {
        summary.blocked += 1;
      } else if (terminal) {
        summary.failed += 1;
      } else {
        summary.requeued += 1;
      }
    }
  }

  return summary;
}

function emptyPreinstallJobStatusCounts(): Record<
  FeaturedAppPreinstallJobStatus,
  number
> {
  return {
    queued: 0,
    in_progress: 0,
    blocked_by_config: 0,
    paused_by_operator: 0,
    completed: 0,
    failed: 0,
  };
}

export async function readFeaturedAppPreinstallJobsStatus(
  env: FeaturedAppCatalogEnv,
): Promise<FeaturedAppPreinstallJobsStatus> {
  const byStatus = emptyPreinstallJobStatusCounts();
  try {
    const rows = await featuredAppCatalogDeps
      .getDb(env.DB)
      .select()
      .from(featuredAppPreinstallJobs)
      .all();
    let latestUpdatedAt: string | null = null;
    const lastErrors: FeaturedAppPreinstallJobsStatus["lastErrors"] = [];

    for (const row of rows) {
      const status = normalizePreinstallJobStatus(row.status);
      byStatus[status] += 1;
      if (
        row.updatedAt &&
        (!latestUpdatedAt || row.updatedAt > latestUpdatedAt)
      ) {
        latestUpdatedAt = row.updatedAt;
      }
      if (row.lastError) {
        lastErrors.push({
          id: row.id,
          spaceId: row.spaceId,
          status,
          lastError: row.lastError,
          updatedAt: row.updatedAt,
        });
      }
    }

    lastErrors.sort((left, right) =>
      String(right.updatedAt ?? "").localeCompare(String(left.updatedAt ?? "")),
    );
    return {
      available: true,
      total: rows.length,
      byStatus,
      latestUpdatedAt,
      lastErrors: lastErrors.slice(0, 10),
    };
  } catch (error) {
    return {
      available: false,
      total: 0,
      byStatus,
      latestUpdatedAt: null,
      lastErrors: [],
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
