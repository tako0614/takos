import { asc, eq } from "drizzle-orm";

import { type Clock, systemClock } from "@takos/worker-platform-utils/clock";
import { type TtlMs, ttlMs } from "@takos/worker-platform-utils/ttl";
import { executeAtomicStatements } from "../../../../infra/db/client.ts";
import {
  featuredAppCatalogConfig,
  featuredAppCatalogEntries,
  featuredAppPreinstallJobs,
} from "../../../../infra/db/index.ts";
import {
  featuredAppCatalogDeps,
  FeaturedAppCatalogInvalidError,
  FeaturedAppCatalogUnavailableError,
  readDefaults,
} from "./featured-app-catalog-internal.ts";
import type {
  FeaturedAppCatalogConfigRow,
  FeaturedAppCatalogDefaults,
  FeaturedAppCatalogEntry,
  FeaturedAppCatalogEnv,
  FeaturedAppCatalogRow,
} from "./featured-app-catalog-types.ts";
import {
  assertUniqueEntries,
  cloneEntries,
  normalizeConfigRow,
  normalizeDatabaseEntry,
  normalizeRepositoryEntry,
} from "./featured-app-validation.ts";

const DB_CATALOG_CACHE_TTL_MS: TtlMs = ttlMs(30_000);

export type PersistedFeaturedAppCatalog = {
  configured: boolean;
  entries: FeaturedAppCatalogEntry[];
};

type PersistedCatalogCacheEntry = {
  key: string;
  catalog: PersistedFeaturedAppCatalog;
  expiresAt: number;
};

let persistedCatalogCache = new WeakMap<
  object,
  PersistedCatalogCacheEntry
>();

export function clearFeaturedAppCatalogCache(): void {
  persistedCatalogCache = new WeakMap();
}

/**
 * Drop the cached catalog for this DB binding in the current isolate.
 * Other isolates refresh independently at the next cache expiry.
 */
export function invalidateCatalogCache(
  dbBinding: FeaturedAppCatalogEnv["DB"],
): void {
  if (typeof dbBinding === "object" && dbBinding !== null) {
    persistedCatalogCache.delete(dbBinding);
  }
}

function defaultsCacheKey(
  defaults: FeaturedAppCatalogDefaults,
): string {
  return JSON.stringify(defaults);
}

export function getCatalogCacheEntry(
  dbBinding: FeaturedAppCatalogEnv["DB"],
): PersistedCatalogCacheEntry | null {
  return typeof dbBinding === "object" && dbBinding !== null
    ? persistedCatalogCache.get(dbBinding) ?? null
    : null;
}

export function setCatalogCacheEntry(
  dbBinding: FeaturedAppCatalogEnv["DB"],
  entry: PersistedCatalogCacheEntry,
): void {
  if (typeof dbBinding === "object" && dbBinding !== null) {
    persistedCatalogCache.set(dbBinding, entry);
  }
}

function clonePersistedCatalog(
  catalog: PersistedFeaturedAppCatalog,
): PersistedFeaturedAppCatalog {
  return {
    configured: catalog.configured,
    entries: cloneEntries(catalog.entries),
  };
}

export async function readPersistedFeaturedAppCatalog(
  env: FeaturedAppCatalogEnv,
  defaults: FeaturedAppCatalogDefaults,
  clock: Clock = systemClock,
): Promise<PersistedFeaturedAppCatalog> {
  const now = clock.now();
  const key = defaultsCacheKey(defaults);
  const cached = getCatalogCacheEntry(env.DB);
  if (cached?.key === key && cached.expiresAt && cached.expiresAt > now) {
    return clonePersistedCatalog(cached.catalog);
  }

  const db = featuredAppCatalogDeps.getDb(env.DB);
  let configRow: FeaturedAppCatalogConfigRow | undefined;
  try {
    configRow = await db
      .select()
      .from(featuredAppCatalogConfig)
      .where(eq(featuredAppCatalogConfig.id, "default"))
      .get();
  } catch (error) {
    throw new FeaturedAppCatalogUnavailableError(
      "featured app catalog config is unavailable",
      { cause: error },
    );
  }
  const configured = normalizeConfigRow(configRow);
  if (configured === false) {
    const catalog = { configured: false, entries: [] };
    setCatalogCacheEntry(env.DB, {
      key,
      catalog: clonePersistedCatalog(catalog),
      expiresAt: now + DB_CATALOG_CACHE_TTL_MS,
    });
    return catalog;
  }

  let rows: FeaturedAppCatalogRow[];
  try {
    rows = await db
      .select()
      .from(featuredAppCatalogEntries)
      .where(eq(featuredAppCatalogEntries.enabled, true))
      .orderBy(
        asc(featuredAppCatalogEntries.position),
        asc(featuredAppCatalogEntries.name),
      )
      .all();
  } catch (error) {
    throw new FeaturedAppCatalogUnavailableError(
      "featured app catalog entries are unavailable",
      { cause: error },
    );
  }

  let entries: FeaturedAppCatalogEntry[];
  try {
    entries = assertUniqueEntries(
      rows.map((row) => normalizeDatabaseEntry(row, defaults)),
    );
  } catch (error) {
    throw new FeaturedAppCatalogInvalidError(
      error instanceof Error ? error.message : String(error),
      { cause: error },
    );
  }
  const catalog = {
    configured: configured === true || entries.length > 0,
    entries,
  };
  setCatalogCacheEntry(env.DB, {
    key,
    catalog: clonePersistedCatalog(catalog),
    expiresAt: now + DB_CATALOG_CACHE_TTL_MS,
  });
  return catalog;
}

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
  // Drop any stale cache entry from this isolate before re-seeding with the
  // freshly written rows. Readers that race with this write therefore never
  // see a half-updated cache state.
  invalidateCatalogCache(env.DB);
  setCatalogCacheEntry(env.DB, {
    key: defaultsCacheKey(defaults),
    catalog: { configured: true, entries: cloneEntries(entries) },
    expiresAt: clock.now() + DB_CATALOG_CACHE_TTL_MS,
  });
  return entries;
}

export async function clearFeaturedAppCatalogEntries(
  env: FeaturedAppCatalogEnv,
  options: { timestamp?: string } = {},
  clock: Clock = systemClock,
): Promise<void> {
  const timestamp = options.timestamp ?? new Date().toISOString();
  await replacePersistedCatalog(env.DB, false, [], timestamp);
  // Drop any stale cache entry from this isolate before re-seeding with the
  // freshly cleared state.
  invalidateCatalogCache(env.DB);
  setCatalogCacheEntry(env.DB, {
    key: defaultsCacheKey(readDefaults(env)),
    catalog: { configured: false, entries: [] },
    expiresAt: clock.now() + DB_CATALOG_CACHE_TTL_MS,
  });
}
