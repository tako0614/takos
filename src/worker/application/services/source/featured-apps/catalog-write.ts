import { eq } from "drizzle-orm";

import { type Clock, systemClock } from "@takos/worker-platform-utils/clock";
import { executeAtomicStatements } from "../../../../infra/db/client.ts";
import {
  featuredAppCatalogConfig,
  featuredAppCatalogEntries,
  featuredAppPreinstallJobs,
} from "../../../../infra/db/index.ts";
import {
  featuredAppCatalogDeps,
  FeaturedAppCatalogInvalidError,
  readDefaults,
} from "./featured-app-catalog-internal.ts";
import type {
  FeaturedAppCatalogEntry,
  FeaturedAppCatalogEnv,
} from "./featured-app-catalog-types.ts";
import {
  assertUniqueEntries,
  normalizeRepositoryEntry,
} from "./featured-app-validation.ts";
import { refreshCatalogCacheAfterWrite } from "./catalog-store.ts";

// One catalog row binds all 14 persisted fields. Seven rows keep each INSERT
// at 98 parameters, below D1 and edge.sql's shared 100-parameter ceiling.
const FEATURED_APP_CATALOG_ROWS_PER_INSERT = 7;

async function replacePersistedCatalog(
  dbBinding: FeaturedAppCatalogEnv["DB"],
  configured: boolean,
  rows: (typeof featuredAppCatalogEntries.$inferInsert)[],
  timestamp: string,
): Promise<void> {
  await executeAtomicStatements(dbBinding, (db) => {
    const deleteEntries = db.delete(featuredAppCatalogEntries);
    const deleteConfig = db
      .delete(featuredAppCatalogConfig)
      .where(eq(featuredAppCatalogConfig.id, "default"));
    const insertConfig = db.insert(featuredAppCatalogConfig).values({
      id: "default",
      configured,
      createdAt: timestamp,
      updatedAt: timestamp,
    });
    // Requeue jobs in the same commit as the catalog they will consume.
    const requeueBlockedJobs = db
      .update(featuredAppPreinstallJobs)
      .set({
        status: "queued",
        nextAttemptAt: timestamp,
        lockedAt: null,
        lastError: null,
        catalogJson: null,
        expectedGroupIdsJson: null,
        applyQueuedAt: null,
        updatedAt: timestamp,
      })
      .where(eq(featuredAppPreinstallJobs.status, "blocked_by_config"));
    const insertEntries = [];
    for (
      let offset = 0;
      offset < rows.length;
      offset += FEATURED_APP_CATALOG_ROWS_PER_INSERT
    ) {
      insertEntries.push(
        db.insert(featuredAppCatalogEntries).values(
          rows.slice(offset, offset + FEATURED_APP_CATALOG_ROWS_PER_INSERT),
        ),
      );
    }
    return [
      deleteEntries,
      deleteConfig,
      insertConfig,
      ...insertEntries,
      requeueBlockedJobs,
    ];
  }, featuredAppCatalogDeps.getDb);
}

export async function saveFeaturedAppCatalogEntries(
  env: FeaturedAppCatalogEnv,
  rawEntries: unknown[],
  options: { timestamp?: string } = {},
  clock: Clock = systemClock,
): Promise<FeaturedAppCatalogEntry[]> {
  const defaults = readDefaults(env);
  let entries: FeaturedAppCatalogEntry[];
  try {
    entries = assertUniqueEntries(
      rawEntries.map((entry) => normalizeRepositoryEntry(entry, defaults)),
    );
  } catch (error) {
    throw new FeaturedAppCatalogInvalidError(
      error instanceof Error ? error.message : String(error),
      { cause: error },
    );
  }
  const timestamp = options.timestamp ?? new Date().toISOString();
  const rows = entries.map((entry, index) => ({
    id: entry.name,
    name: entry.name,
    title: entry.title,
    icon: entry.icon ?? null,
    repositoryUrl: entry.repositoryUrl,
    ref: entry.ref,
    refType: entry.refType,
    preinstall: entry.preinstall,
    backendName: entry.backendName ?? null,
    envName: entry.envName ?? null,
    position: index,
    enabled: true,
    createdAt: timestamp,
    updatedAt: timestamp,
  }));
  await replacePersistedCatalog(env.DB, true, rows, timestamp);
  refreshCatalogCacheAfterWrite(env, { configured: true, defaults, entries }, clock);
  return entries;
}

export async function clearFeaturedAppCatalogEntries(
  env: FeaturedAppCatalogEnv,
  options: { timestamp?: string } = {},
  clock: Clock = systemClock,
): Promise<void> {
  const timestamp = options.timestamp ?? new Date().toISOString();
  await replacePersistedCatalog(env.DB, false, [], timestamp);
  refreshCatalogCacheAfterWrite(env, { configured: false }, clock);
}
