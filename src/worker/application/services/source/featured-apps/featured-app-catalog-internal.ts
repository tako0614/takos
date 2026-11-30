import { getDb } from "../../../../infra/db/index.ts";

import { normalizeBackend, normalizeRefType, readBool } from "./featured-app-validation.ts";
import type {
  FeaturedAppCatalogDefaults,
  FeaturedAppCatalogEnv,
} from "./featured-app-catalog-types.ts";
import { type TtlMs, ttlMs } from "@takos/worker-platform-utils/ttl";

export type FeaturedAppFetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export class FeaturedAppCatalogUnavailableError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "FeaturedAppCatalogUnavailableError";
  }
}

export class FeaturedAppCatalogInvalidError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "FeaturedAppCatalogInvalidError";
  }
}

export class FeaturedAppPreinstallConflictError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "FeaturedAppPreinstallConflictError";
  }
}

export const featuredAppCatalogDeps: {
  getDb: typeof getDb;
  fetch: FeaturedAppFetch;
} = {
  getDb,
  fetch: (input, init) => fetch(input, init),
};

export const FEATURED_APP_PREINSTALL_MAX_ATTEMPTS = 8;
export const FEATURED_APP_PREINSTALL_LEASE_MS: TtlMs = ttlMs(15 * 60_000);

export function readDefaults(
  env: FeaturedAppCatalogEnv,
): FeaturedAppCatalogDefaults {
  try {
    const ref = env.TAKOS_FEATURED_APP_REF?.trim();
    return {
      preinstall: readBool(env.TAKOS_FEATURED_APPS_PREINSTALL, false),
      ref: ref || "main",
      refFromEnv: Boolean(ref),
      refType: normalizeRefType(
        env.TAKOS_FEATURED_APP_REF_TYPE,
        "TAKOS_FEATURED_APP_REF_TYPE",
      ),
      backendName: normalizeBackend(
        env.TAKOS_FEATURED_APP_BACKEND,
        "TAKOS_FEATURED_APP_BACKEND",
      ),
      envName: env.TAKOS_FEATURED_APP_ENV?.trim() || undefined,
    };
  } catch (error) {
    throw new FeaturedAppCatalogInvalidError(
      error instanceof Error ? error.message : String(error),
      { cause: error },
    );
  }
}

export async function runDbStatement(
  statement: { run?: () => Promise<unknown> },
): Promise<void> {
  if (typeof statement.run === "function") {
    await statement.run();
  } else {
    await statement;
  }
}

export function isFeaturedAppCatalogInvalidError(
  error: unknown,
): boolean {
  return error instanceof FeaturedAppCatalogInvalidError;
}

export function isFeaturedAppCatalogConfigError(
  error: unknown,
): boolean {
  return error instanceof FeaturedAppCatalogInvalidError;
}

export function hasFeaturedAppCatalogEnvOverride(
  env: FeaturedAppCatalogEnv,
): boolean {
  return Boolean(
    env.TAKOS_FEATURED_APP_CATALOG_JSON?.trim() ||
      env.TAKOS_FEATURED_APP_REPOSITORIES_JSON?.trim(),
  );
}

export function isPreinstallJobStatus(
  value: string,
): value is import("./featured-app-catalog-types.ts").FeaturedAppPreinstallJobStatus {
  return value === "queued" || value === "in_progress" ||
    value === "blocked_by_config" || value === "paused_by_operator" ||
    value === "completed" || value === "failed";
}

export function normalizePreinstallJobStatus(
  value: string,
): import("./featured-app-catalog-types.ts").FeaturedAppPreinstallJobStatus {
  return isPreinstallJobStatus(value) ? value : "queued";
}
