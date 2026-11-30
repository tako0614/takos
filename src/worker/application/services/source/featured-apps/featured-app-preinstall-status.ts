import { featuredAppPreinstallJobs } from "../../../../infra/db/index.ts";
import {
  featuredAppCatalogDeps,
  normalizePreinstallJobStatus,
} from "./featured-app-catalog-internal.ts";
import type {
  FeaturedAppCatalogEnv,
  FeaturedAppPreinstallJobsStatus,
  FeaturedAppPreinstallJobStatus,
} from "./featured-app-catalog-types.ts";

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
