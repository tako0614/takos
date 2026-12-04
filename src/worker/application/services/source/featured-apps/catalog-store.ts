import { asc, eq } from "drizzle-orm";

import { type Clock, systemClock } from "@takos/worker-platform-utils/clock";
import { type TtlMs, ttlMs } from "@takos/worker-platform-utils/ttl";
import {
  featuredAppCatalogConfig,
  featuredAppCatalogEntries,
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

/** Publish the committed catalog to the current isolate's read cache. */
export function refreshCatalogCacheAfterWrite(
  env: FeaturedAppCatalogEnv,
  catalog:
    | {
      configured: true;
      defaults: FeaturedAppCatalogDefaults;
      entries: FeaturedAppCatalogEntry[];
    }
    | { configured: false },
  clock: Clock,
): void {
  invalidateCatalogCache(env.DB);
  setCatalogCacheEntry(env.DB, {
    key: defaultsCacheKey(catalog.configured ? catalog.defaults : readDefaults(env)),
    catalog: catalog.configured
      ? { configured: true, entries: cloneEntries(catalog.entries) }
      : { configured: false, entries: [] },
    expiresAt: clock.now() + DB_CATALOG_CACHE_TTL_MS,
  });
}
