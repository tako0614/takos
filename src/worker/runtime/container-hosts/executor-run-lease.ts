import { getDb } from "../../infra/db/index.ts";
import { runs } from "../../infra/db/schema.ts";
import { eq } from "drizzle-orm";
import { logError } from "../../shared/utils/logger.ts";
import type { Env } from "../../shared/types/index.ts";
import { err, readRunServiceId } from "./executor-utils.ts";

/**
 * Fence a run-scoped, side-effecting control RPC to the caller's token-bound
 * lease before it mutates or continues executing the run.
 *
 * executor-host overwrites `body.serviceId` with the verified per-run proxy
 * token, but that token stays valid for STALE_PROXY_TOKEN_MS (15min) after the
 * stale-recovery path re-enqueues the run under a NEW serviceId/leaseVersion
 * (stale-worker threshold 5min) — a 5-15min window in which a re-claimed run is
 * owned by a fresh lease while the original container is still alive with a
 * valid token. Without this fence that zombie container could keep writing
 * messages, finalizing memory, emitting events, or executing side-effecting
 * tools for a run that no longer belongs to it. Mirrors the WHERE-clause fences
 * on handleHeartbeat / handleRunFail / handleRunReset.
 *
 * Returns an error Response to short-circuit with, or null when the lease is
 * current. When the body carries no token-bound serviceId (e.g. the in-process
 * local-platform dev path, which is single-process and has no zombie window)
 * the fence is skipped.
 */
export async function ensureRunLease(
  env: Pick<Env, "DB">,
  runId: string,
  body: {
    readonly serviceId?: unknown;
    readonly workerId?: unknown;
    readonly leaseVersion?: unknown;
  },
  options: { readonly allowTerminalRetry?: boolean } = {},
): Promise<Response | null> {
  const serviceId = readRunServiceId(body);
  if (!serviceId) return null;
  const leaseVersion =
    typeof body.leaseVersion === "number" ? body.leaseVersion : null;
  let run:
    | { serviceId: string | null; leaseVersion: number; status: string }
    | undefined;
  try {
    run = await getDb(env.DB)
      .select({
        serviceId: runs.serviceId,
        leaseVersion: runs.leaseVersion,
        status: runs.status,
      })
      .from(runs)
      .where(eq(runs.id, runId))
      .get();
  } catch (error) {
    logError("Run lease lookup failed", error, {
      module: "executor-host",
      runId,
    });
    return err("Run lease lookup failed", 503);
  }
  if (!run) return err("Run not found", 404);
  if (run.serviceId !== serviceId) return err("Lease lost", 409);
  if (leaseVersion !== null && run.leaseVersion !== leaseVersion) {
    return err("Lease lost", 409);
  }
  if (run.status !== "running" && !options.allowTerminalRetry) {
    // Terminal status revokes the executor's authority just like a replaced
    // service/lease. Keep the canonical lease-lost wire signal so the Rust
    // heartbeat/finalization path cancels cleanly instead of retrying failure
    // reporting for a user-cancelled run.
    return err("Lease lost", 409);
  }
  return null;
}
