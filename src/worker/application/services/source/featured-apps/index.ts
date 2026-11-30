import type {
  FeaturedAppCatalogEnv,
  FeaturedAppReconcileStatus,
} from "./featured-app-catalog-types.ts";
import { readFeaturedAppPreinstallJobsStatus } from "./featured-app-preinstall-jobs.ts";
import { resolveFeaturedAppCatalogStatus } from "./featured-app-resolution.ts";

export {
  clearFeaturedAppCatalogCache,
  clearFeaturedAppCatalogEntries,
  invalidateCatalogCache,
  saveFeaturedAppCatalogEntries,
} from "./catalog-store.ts";

export {
  featuredAppCatalogDeps,
  hasFeaturedAppCatalogEnvOverride,
  isFeaturedAppCatalogConfigError,
  isFeaturedAppCatalogInvalidError,
} from "./featured-app-catalog-internal.ts";

export {
  resolveFeaturedAppCatalog,
  resolveFeaturedAppCatalogForBootstrap,
  resolveFeaturedAppInstallConfig,
  resolveStaticFeaturedAppCatalog,
} from "./featured-app-resolution.ts";

export {
  applyFeaturedAppInstallation,
  enqueueFeaturedAppPreinstallJob,
  preinstallFeaturedAppsForSpace,
  processFeaturedAppPreinstallJobs,
} from "./featured-app-preinstall-jobs.ts";

export type {
  FeaturedAppServiceBindingSummary,
  FeaturedAppServiceBindingType,
  FeaturedAppCatalogEntry,
  FeaturedAppCatalogEnv,
  FeaturedAppCatalogStatus,
  FeaturedAppCatalogStatusSource,
  FeaturedAppInstallConfig,
  FeaturedAppPreinstallJobsStatus,
  FeaturedAppPreinstallJobStatus,
  FeaturedAppPreinstallJobSummary,
  FeaturedAppReconcileStatus,
  FeaturedAppRuntimeMode,
} from "./featured-app-catalog-types.ts";

export async function getFeaturedAppReconcileStatus(
  env: FeaturedAppCatalogEnv,
): Promise<FeaturedAppReconcileStatus> {
  const [catalog, jobs] = await Promise.all([
    resolveFeaturedAppCatalogStatus(env),
    readFeaturedAppPreinstallJobsStatus(env),
  ]);
  return { catalog, jobs };
}
