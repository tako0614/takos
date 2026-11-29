import { Hono } from "hono";
import type { Env } from "../../../shared/types/index.ts";
import {
  clearFeaturedAppCatalogEntries,
  getFeaturedAppReconcileStatus,
  hasFeaturedAppCatalogEnvOverride,
  isFeaturedAppCatalogInvalidError,
  saveFeaturedAppCatalogEntries,
} from "../../../application/services/source/featured-app-catalog.ts";
import { internalAccessFailure } from "./access.ts";

function isFeaturedAppCatalogSaveValidationError(error: unknown): boolean {
  if (isFeaturedAppCatalogInvalidError(error)) return true;
  if (!(error instanceof Error)) return false;
  return [
    "featured app catalog ",
    "featured app group name is invalid:",
    "featured app repository URL must ",
    "duplicate featured app group name:",
    "duplicate featured app repository URL:",
  ].some((prefix) => error.message.startsWith(prefix));
}

export const featuredAppCatalogOperatorRoutes = new Hono<{ Bindings: Env }>();

featuredAppCatalogOperatorRoutes.put("/internal/featured-app-catalog", async (c) => {
  const env = c.env;
  const denied = internalAccessFailure(c);
  if (denied) return c.json(denied.body, denied.status);

  if (hasFeaturedAppCatalogEnvOverride(env)) {
    return c.json(
      {
        error: {
          code: "CONFLICT",
          message:
            "TAKOS_FEATURED_APP_CATALOG_JSON or TAKOS_FEATURED_APP_REPOSITORIES_JSON is configured; env overrides DB-operator-provided coverage app catalog. Remove the env override before saving DB catalog.",
        },
      },
      409,
    );
  }

  const body = (await c.req.json().catch(() => null)) as
    { entries?: unknown; repositories?: unknown } | unknown[];
  const entries = Array.isArray(body)
    ? body
    : Array.isArray(body?.entries)
      ? body.entries
      : Array.isArray(body?.repositories)
        ? body.repositories
        : null;
  if (!entries) {
    return c.json(
      {
        error: {
          code: "BAD_REQUEST",
          message:
            "Expected a JSON array, or an object with entries/repositories array",
        },
      },
      400,
    );
  }

  let saved;
  try {
    saved = await saveFeaturedAppCatalogEntries(env, entries);
  } catch (error) {
    if (isFeaturedAppCatalogSaveValidationError(error)) {
      return c.json(
        {
          error: {
            code: "BAD_REQUEST",
            message: error instanceof Error ? error.message : String(error),
          },
        },
        400,
      );
    }
    throw error;
  }
  return c.json({ entries: saved });
});

featuredAppCatalogOperatorRoutes.delete("/internal/featured-app-catalog", async (c) => {
  const env = c.env;
  const denied = internalAccessFailure(c);
  if (denied) return c.json(denied.body, denied.status);

  if (hasFeaturedAppCatalogEnvOverride(env)) {
    return c.json(
      {
        error: {
          code: "CONFLICT",
          message:
            "TAKOS_FEATURED_APP_CATALOG_JSON or TAKOS_FEATURED_APP_REPOSITORIES_JSON is configured; env overrides DB-operator-provided coverage app catalog. Remove the env override before clearing DB catalog.",
        },
      },
      409,
    );
  }

  await clearFeaturedAppCatalogEntries(env);
  return c.json({ status: "ok" });
});

featuredAppCatalogOperatorRoutes.get("/api/internal/v1/featured-apps/status", async (c) => {
  const env = c.env;
  const denied = internalAccessFailure(c);
  if (denied) return c.json(denied.body, denied.status);

  try {
    return c.json(await getFeaturedAppReconcileStatus(env));
  } catch (error) {
    if (isFeaturedAppCatalogInvalidError(error)) {
      return c.json({
        catalog: {
          source: "invalid",
          preinstallEnabled: null,
          entries: [],
          totalEntries: 0,
          preinstallEntries: 0,
          error: error instanceof Error ? error.message : String(error),
        },
        jobs: {
          available: false,
          total: 0,
          byStatus: {},
          latestUpdatedAt: null,
          lastErrors: [],
        },
      });
    }
    throw error;
  }
});
