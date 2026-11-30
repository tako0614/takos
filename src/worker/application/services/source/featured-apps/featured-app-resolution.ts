import { logWarn } from "../../../../shared/utils/logger.ts";
import {
  readPersistedFeaturedAppCatalog,
  type PersistedFeaturedAppCatalog,
} from "./catalog-store.ts";
import {
  FeaturedAppCatalogInvalidError,
  FeaturedAppCatalogUnavailableError,
  readDefaults,
} from "./featured-app-catalog-internal.ts";
import type {
  FeaturedAppCatalogDefaults,
  FeaturedAppCatalogEntry,
  FeaturedAppCatalogEnv,
  FeaturedAppCatalogStatus,
  FeaturedAppCatalogStatusSource,
  FeaturedAppInstallConfig,
} from "./featured-app-catalog-types.ts";
import { FALLBACK_FEATURED_APP_CATALOG } from "./featured-app-fallback-catalog.ts";
import {
  assertUniqueEntries,
  cloneEntries,
  normalizeEntry,
  normalizeRepositoryEntry,
  readEnvString,
} from "./featured-app-validation.ts";

function normalizeHttpUrl(value: string, field: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new FeaturedAppCatalogInvalidError(
      `${field} must be an absolute HTTP URL`,
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new FeaturedAppCatalogInvalidError(`${field} must use http or https`);
  }
  if (parsed.username || parsed.password) {
    throw new FeaturedAppCatalogInvalidError(
      `${field} must not include credentials`,
    );
  }
  return parsed.toString();
}

export function resolveFeaturedAppInstallConfig(
  env: FeaturedAppCatalogEnv,
): FeaturedAppInstallConfig | null {
  const controlUrl =
    readEnvString(env.TAKOS_FEATURED_APP_INSTALL_URL) ??
    readEnvString(env.TAKOSUMI_ACCOUNTS_INTERNAL_URL) ??
    readEnvString(env.TAKOSUMI_ACCOUNTS_URL);
  const token =
    readEnvString(env.TAKOS_FEATURED_APP_INSTALL_TOKEN) ??
    readEnvString(env.TAKOSUMI_ACCOUNTS_TOKEN);
  const accountId =
    readEnvString(env.TAKOS_FEATURED_APP_INSTALL_ACCOUNT_ID) ??
    readEnvString(env.TAKOS_APP_INSTALL_ACCOUNT_ID);
  const mode =
    readEnvString(env.TAKOS_FEATURED_APP_INSTALL_MODE) ??
    readEnvString(env.TAKOS_APP_INSTALL_MODE);
  const configured = Boolean(controlUrl || token || accountId || mode);
  if (!configured) return null;
  if (!controlUrl || !token || !accountId) {
    throw new FeaturedAppCatalogInvalidError(
      "Featured app Capsule automation requires canonical control URL, token, and Takosumi Workspace id",
    );
  }
  return {
    controlUrl: normalizeHttpUrl(controlUrl, "TAKOS_FEATURED_APP_INSTALL_URL"),
    token,
    workspaceId: accountId,
    ...(mode ? { mode } : {}),
  };
}

function parseOperatorCatalog(
  env: FeaturedAppCatalogEnv,
  defaults: FeaturedAppCatalogDefaults,
): FeaturedAppCatalogEntry[] | null {
  const raw = env.TAKOS_FEATURED_APP_CATALOG_JSON?.trim();
  if (!raw) return null;
  const parsed = JSON.parse(raw) as unknown;
  if (!Array.isArray(parsed)) {
    throw new Error("TAKOS_FEATURED_APP_CATALOG_JSON must be an array");
  }
  return assertUniqueEntries(
    parsed.map((entry) => normalizeEntry(entry, defaults)),
  );
}

function parseOperatorRepositories(
  env: FeaturedAppCatalogEnv,
  defaults: FeaturedAppCatalogDefaults,
): FeaturedAppCatalogEntry[] | null {
  const raw = env.TAKOS_FEATURED_APP_REPOSITORIES_JSON?.trim();
  if (!raw) return null;
  const parsed = JSON.parse(raw) as unknown;
  if (!Array.isArray(parsed)) {
    throw new Error("TAKOS_FEATURED_APP_REPOSITORIES_JSON must be an array");
  }
  return assertUniqueEntries(
    parsed.map((entry) => normalizeRepositoryEntry(entry, defaults)),
  );
}

function parseConfiguredCatalog(
  env: FeaturedAppCatalogEnv,
  defaults: FeaturedAppCatalogDefaults,
): FeaturedAppCatalogEntry[] | null {
  try {
    return (
      parseOperatorCatalog(env, defaults) ??
      parseOperatorRepositories(env, defaults)
    );
  } catch (error) {
    throw new FeaturedAppCatalogInvalidError(
      error instanceof Error ? error.message : String(error),
      { cause: error },
    );
  }
}

export function resolveFallbackFeaturedAppCatalog(
  _env: FeaturedAppCatalogEnv,
  _defaults: FeaturedAppCatalogDefaults,
): FeaturedAppCatalogEntry[] {
  return cloneEntries([...FALLBACK_FEATURED_APP_CATALOG]);
}

export function resolveStaticFeaturedAppCatalog(
  env: FeaturedAppCatalogEnv,
): FeaturedAppCatalogEntry[] {
  const defaults = readDefaults(env);

  const operatorCatalog = parseConfiguredCatalog(env, defaults);
  if (operatorCatalog) return operatorCatalog;

  return resolveFallbackFeaturedAppCatalog(env, defaults);
}

/**
 * Static resolver for env-configured/default catalog. Use
 * `resolveFeaturedAppCatalogForBootstrap` when DB-managed operator
 * configuration must be considered.
 */
export const resolveFeaturedAppCatalog = resolveStaticFeaturedAppCatalog;

export async function resolveFeaturedAppCatalogForBootstrap(
  env: FeaturedAppCatalogEnv,
): Promise<FeaturedAppCatalogEntry[]> {
  const defaults = readDefaults(env);
  if (!defaults.preinstall) {
    return resolveFallbackFeaturedAppCatalog(env, defaults);
  }
  const operatorCatalog = parseConfiguredCatalog(env, defaults);
  if (operatorCatalog) return operatorCatalog;

  let persistedCatalog: PersistedFeaturedAppCatalog;
  try {
    persistedCatalog = await readPersistedFeaturedAppCatalog(env, defaults);
  } catch (error) {
    if (!(error instanceof FeaturedAppCatalogUnavailableError)) {
      throw error;
    }
    logWarn("Falling back after featured app catalog DB read failed", {
      module: "featured_app_catalog",
      error: error.cause instanceof Error ? error.cause.message : error.message,
    });
    return resolveFallbackFeaturedAppCatalog(env, defaults);
  }
  if (persistedCatalog.configured) return persistedCatalog.entries;

  return resolveFallbackFeaturedAppCatalog(env, defaults);
}

export async function resolveFeaturedAppCatalogStatus(
  env: FeaturedAppCatalogEnv,
): Promise<FeaturedAppCatalogStatus> {
  const defaults = readDefaults(env);
  if (!defaults.preinstall) {
    return featuredAppCatalogStatus(
      "disabled",
      defaults,
      resolveFallbackFeaturedAppCatalog(env, defaults),
    );
  }

  const catalogRaw = env.TAKOS_FEATURED_APP_CATALOG_JSON?.trim();
  const repositoriesRaw = env.TAKOS_FEATURED_APP_REPOSITORIES_JSON?.trim();
  if (catalogRaw) {
    try {
      return featuredAppCatalogStatus(
        "env_catalog",
        defaults,
        parseOperatorCatalog(env, defaults) ?? [],
      );
    } catch (error) {
      throw new FeaturedAppCatalogInvalidError(
        error instanceof Error ? error.message : String(error),
        { cause: error },
      );
    }
  }
  if (repositoriesRaw) {
    try {
      return featuredAppCatalogStatus(
        "env_repositories",
        defaults,
        parseOperatorRepositories(env, defaults) ?? [],
      );
    } catch (error) {
      throw new FeaturedAppCatalogInvalidError(
        error instanceof Error ? error.message : String(error),
        { cause: error },
      );
    }
  }

  let persistedCatalog: PersistedFeaturedAppCatalog;
  try {
    persistedCatalog = await readPersistedFeaturedAppCatalog(env, defaults);
  } catch (error) {
    if (!(error instanceof FeaturedAppCatalogUnavailableError)) {
      throw error;
    }
    return featuredAppCatalogStatus(
      "fallback",
      defaults,
      resolveFallbackFeaturedAppCatalog(env, defaults),
    );
  }
  if (persistedCatalog.configured) {
    return featuredAppCatalogStatus("db", defaults, persistedCatalog.entries);
  }

  return featuredAppCatalogStatus(
    "fallback",
    defaults,
    resolveFallbackFeaturedAppCatalog(env, defaults),
  );
}

function featuredAppCatalogStatus(
  source: FeaturedAppCatalogStatusSource,
  defaults: FeaturedAppCatalogDefaults,
  entries: FeaturedAppCatalogEntry[],
): FeaturedAppCatalogStatus {
  const cloned = cloneEntries(entries);
  return {
    source,
    preinstallEnabled: defaults.preinstall,
    entries: cloned,
    totalEntries: cloned.length,
    preinstallEntries: cloned.filter((entry) => entry.preinstall).length,
  };
}
