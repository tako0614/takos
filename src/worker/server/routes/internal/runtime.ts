import { Hono } from "hono";
import type { Env } from "../../../shared/types/index.ts";
import { validateInternalApiAccess } from "../../middleware/internal-access.ts";
import { resolveRuntimeCapabilities } from "../../../platform/runtime-capabilities.ts";
import {
  ensureSchemaReady,
  resetSchemaGate,
} from "../../../platform/migrations/schema-gate.ts";
import {
  readSchemaStatus,
  runPendingMigrations,
} from "../../../platform/migrations/runtime-migrations.ts";

// The two things an operator needs when an install lands in a reduced mode:
// which capabilities this deployment actually has, and where the D1 schema
// stands. Both are exempt from the schema gate (`schema-gate.ts`), so they
// still answer while migration is pending or after it failed.

function internalAccessFailure(
  c: { req: { url: string; header(name: string): string | undefined }; env: Env },
): { status: 403; body: { error: { code: string; message: string } } } | null {
  const access = validateInternalApiAccess(c.req.url, c.env, (name) =>
    c.req.header(name),
  );
  if (access.ok) return null;
  return {
    status: access.status,
    body: { error: { code: "FORBIDDEN", message: access.message } },
  };
}

export const runtimeOperatorRoutes = new Hono<{ Bindings: Env }>();

runtimeOperatorRoutes.get("/internal/runtime/status", async (c) => {
  const denied = internalAccessFailure(c);
  if (denied) return c.json(denied.body, denied.status);

  const capabilities = resolveRuntimeCapabilities(c.env);
  const schema = await readSchemaStatus(c.env.DB).catch((error) => ({
    state: "failed" as const,
    total: 0,
    applied: 0,
    pending: [] as string[],
    ledgerTable: "unknown",
    error: error instanceof Error ? error.message : String(error),
  }));

  return c.json({
    status: schema.state === "ready" ? "ok" : schema.state,
    capabilities,
    schema,
  });
});

runtimeOperatorRoutes.post("/internal/runtime/migrate", async (c) => {
  const denied = internalAccessFailure(c);
  if (denied) return c.json(denied.body, denied.status);

  // The explicit trigger retries a recorded failure immediately instead of
  // waiting out the cool-down that protects ordinary request traffic.
  const schema = await runPendingMigrations(c.env.DB, { retryFailed: true });
  resetSchemaGate(c.env.DB);
  if (schema.state === "ready") {
    await ensureSchemaReady(c.env.DB);
  }
  return c.json({ schema }, schema.state === "failed" ? 500 : 200);
});
