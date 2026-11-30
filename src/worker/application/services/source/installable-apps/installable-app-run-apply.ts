import { BadGatewayError } from "@takos/worker-platform-utils/errors";
import {
  takosumiRunApprovePath,
  takosumiRunApplyPath,
  takosumiRunPath,
} from "../../takosumi-control-paths.ts";
import {
  fetchControlJson,
  readRecord,
  readString,
  requireControlUrl,
  type InstallableAppInstallConfig,
  type InstallableAppUpstreamResponse,
} from "./installable-app-upstream.ts";

const RUN_MUTATION_MAX_ATTEMPTS = 2;

function exactPlanReferenceFromBody(
  expected: Record<string, unknown>,
  workspaceId: string | undefined,
  capsuleId?: string,
): { runId: string; capsuleId: string } {
  const runId = readString(expected.runId) ?? readString(expected.planRunId);
  const planRunId = readString(expected.planRunId);
  const expectedWorkspaceId = readString(expected.workspaceId);
  const expectedCapsuleId = readString(expected.capsuleId);
  if (!runId || (workspaceId && !expectedWorkspaceId) || !expectedCapsuleId) {
    throw new Error("canonical plan reference is incomplete");
  }
  if (planRunId && planRunId !== runId) {
    throw new Error("canonical plan reference has conflicting Run references");
  }
  if (workspaceId && expectedWorkspaceId !== workspaceId) {
    throw new Error("canonical plan reference belongs to another Workspace");
  }
  if (capsuleId && expectedCapsuleId !== capsuleId) {
    throw new Error("canonical plan reference belongs to another Capsule");
  }
  return { runId, capsuleId: expectedCapsuleId };
}

type ExactPlanReference = ReturnType<typeof exactPlanReferenceFromBody>;

function assertExactCanonicalRun(
  response: InstallableAppUpstreamResponse,
  exact: ExactPlanReference,
  workspaceId: string | undefined,
): Record<string, unknown> {
  const run = readRecord(response.body?.run);
  if (!run) throw new Error("canonical Run response is missing run");
  if (readString(run.id) !== exact.runId) {
    throw new Error("canonical Run response has another Run id");
  }
  if (workspaceId && readString(run.workspaceId) !== workspaceId) {
    throw new Error("canonical Run belongs to another Workspace");
  }
  if (readString(run.capsuleId) !== exact.capsuleId) {
    throw new Error("canonical Run belongs to another Capsule");
  }
  return run;
}

async function readExactCanonicalRun(
  exact: ExactPlanReference,
  workspaceId: string | undefined,
  config: InstallableAppInstallConfig,
): Promise<InstallableAppUpstreamResponse> {
  const response = await fetchControlJson(
    requireControlUrl(config),
    takosumiRunPath(exact.runId),
    { method: "GET" },
    config,
  );
  if (response.status < 400) {
    assertExactCanonicalRun(response, exact, workspaceId);
  }
  return response;
}

function runNotApplyableResponse(
  exact: ExactPlanReference,
  status: string,
  approvalRequired: boolean,
): InstallableAppUpstreamResponse {
  return {
    status: 409,
    body: {
      error: {
        code: "failed_precondition",
        message: approvalRequired
          ? `canonical Run ${exact.runId} is waiting_approval; delegated interactive approval is required`
          : `canonical Run ${exact.runId} is ${status}; only succeeded Runs can apply`,
      },
    },
  };
}

async function postIdempotentRunMutation(
  path: string,
  operation: "approval" | "apply",
  config: InstallableAppInstallConfig,
): Promise<InstallableAppUpstreamResponse> {
  let lastError: unknown;
  for (let attempt = 0; attempt < RUN_MUTATION_MAX_ATTEMPTS; attempt += 1) {
    try {
      return await fetchControlJson(
        requireControlUrl(config),
        path,
        { method: "POST", body: "{}" },
        config,
      );
    } catch (error) {
      lastError = error;
    }
  }
  throw new BadGatewayError(
    `Takosumi Run ${operation} outcome is indeterminate after a bounded idempotent replay${
      lastError instanceof Error ? `: ${lastError.message}` : ""
    }`,
  );
}

async function applyExactCanonicalRun(
  exact: ExactPlanReference,
  workspaceId: string | undefined,
  config: InstallableAppInstallConfig,
  approveWaitingRun: boolean,
): Promise<InstallableAppUpstreamResponse> {
  const observed = await readExactCanonicalRun(exact, workspaceId, config);
  if (observed.status >= 400) return observed;
  const observedStatus = readString(
    assertExactCanonicalRun(observed, exact, workspaceId).status,
  );

  if (observedStatus === "waiting_approval") {
    if (!approveWaitingRun) {
      return runNotApplyableResponse(exact, observedStatus, true);
    }

    let approved: InstallableAppUpstreamResponse | undefined;
    let approvalTransportError: unknown;
    try {
      approved = await postIdempotentRunMutation(
        takosumiRunApprovePath(exact.runId),
        "approval",
        config,
      );
      if (approved.status < 400) {
        assertExactCanonicalRun(approved, exact, workspaceId);
      }
    } catch (error) {
      approvalTransportError = error;
    }

    // The approve endpoint is idempotent, but a response can still be lost or
    // a concurrent approver can win its CAS. Re-read the exact Run before any
    // apply so only the authoritative succeeded projection clears the gate.
    const afterApproval = await readExactCanonicalRun(
      exact,
      workspaceId,
      config,
    );
    if (afterApproval.status >= 400) {
      if (approvalTransportError) throw approvalTransportError;
      return afterApproval;
    }
    const afterApprovalStatus = readString(
      assertExactCanonicalRun(afterApproval, exact, workspaceId).status,
    );
    if (afterApprovalStatus !== "succeeded") {
      if (approvalTransportError) throw approvalTransportError;
      if (approved && approved.status >= 400) return approved;
      return runNotApplyableResponse(
        exact,
        afterApprovalStatus ?? "unknown",
        true,
      );
    }
  } else if (observedStatus !== "succeeded") {
    return runNotApplyableResponse(
      exact,
      observedStatus ?? "unknown",
      false,
    );
  }

  return await postIdempotentRunMutation(
    takosumiRunApplyPath(exact.runId),
    "apply",
    config,
  );
}

export async function applyExpectedCanonicalRun(
  input: {
    readonly expected: Record<string, unknown>;
    readonly workspaceId?: string;
    readonly capsuleId?: string;
    readonly approveWaitingRun: boolean;
  },
  config: InstallableAppInstallConfig,
): Promise<InstallableAppUpstreamResponse> {
  const exact = exactPlanReferenceFromBody(
    input.expected,
    input.workspaceId,
    input.capsuleId,
  );
  return await applyExactCanonicalRun(
    exact,
    input.workspaceId,
    config,
    input.approveWaitingRun,
  );
}
