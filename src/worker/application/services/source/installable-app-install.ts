import { readEnvString } from "./featured-app-validation.ts";
import { applyExpectedCanonicalRun } from "./installable-app-run-apply.ts";
import {
  takosumiCapsulePath,
  takosumiCapsuleDestroyPlanPath,
} from "../takosumi-control-paths.ts";
import type { InstallableAppRevisionOperation } from "./installable-app-plan-coordination.ts";
import {
  exactPlanReference,
  fetchControlJson,
  normalizeHttpUrl,
  readRecord,
  readString,
  requireAccountsConfig,
  type InstallableAppAccountsConfig,
  type InstallableAppInstallConfig,
  type InstallableAppInstallEnv,
  type InstallableAppUpstreamResponse,
} from "./installable-app-upstream.ts";

export {
  installableAppInstallDeps,
  type InstallableAppAccountsConfig,
  type InstallableAppInstallConfig,
  type InstallableAppUpstreamResponse,
} from "./installable-app-upstream.ts";

export type InstallableAppApplyInput = {
  workspaceId?: string;
  expected: Record<string, unknown>;
};

export type InstallableAppRevisionApplyInput = {
  workspaceId?: string;
  capsuleId: string;
  operation: InstallableAppRevisionOperation;
  expected: Record<string, unknown>;
};

export function resolveInstallableAppInstallConfig(
  env: InstallableAppInstallEnv,
): InstallableAppInstallConfig | null {
  const controlUrl =
    readEnvString(env.TAKOSUMI_ACCOUNTS_INTERNAL_URL) ??
    readEnvString(env.TAKOSUMI_ACCOUNTS_URL);
  const token = readEnvString(env.TAKOSUMI_ACCOUNTS_TOKEN);
  const accountId = readEnvString(env.TAKOS_APP_INSTALL_ACCOUNT_ID);
  const configured = Boolean(controlUrl || token || accountId);
  if (!configured) return null;
  return {
    ...(controlUrl
      ? {
          controlUrl: normalizeHttpUrl(
            controlUrl,
            "TAKOSUMI_ACCOUNTS_URL",
          ),
        }
      : {}),
    ...(token ? { token } : {}),
    ...(accountId ? { accountId } : {}),
  };
}

export async function applyInstallableAppCapsule(
  input: InstallableAppApplyInput,
  config: InstallableAppInstallConfig,
): Promise<InstallableAppUpstreamResponse> {
  return await applyExpectedCanonicalRun(
    {
      expected: input.expected,
      workspaceId: input.workspaceId,
      approveWaitingRun: false,
    },
    config,
  );
}

export async function approveAndApplyInstallableAppCapsule(
  input: InstallableAppApplyInput,
  config: InstallableAppInstallConfig,
): Promise<InstallableAppUpstreamResponse> {
  return await applyExpectedCanonicalRun(
    {
      expected: input.expected,
      workspaceId: input.workspaceId,
      approveWaitingRun: true,
    },
    config,
  );
}

export async function applyInstallableAppRevision(
  input: InstallableAppRevisionApplyInput,
  config: InstallableAppInstallConfig,
): Promise<InstallableAppUpstreamResponse> {
  return await applyExpectedCanonicalRun(
    {
      expected: input.expected ?? {},
      workspaceId: input.workspaceId,
      capsuleId: input.capsuleId,
      approveWaitingRun: false,
    },
    config,
  );
}

export async function approveAndApplyInstallableAppRevision(
  input: InstallableAppRevisionApplyInput,
  config: InstallableAppInstallConfig,
): Promise<InstallableAppUpstreamResponse> {
  return await applyExpectedCanonicalRun(
    {
      expected: input.expected ?? {},
      workspaceId: input.workspaceId,
      capsuleId: input.capsuleId,
      approveWaitingRun: true,
    },
    config,
  );
}

export async function deleteInstallableAppCapsule(
  capsuleId: string,
  workspaceId: string | undefined,
  config: InstallableAppAccountsConfig | null,
  reason?: string,
): Promise<InstallableAppUpstreamResponse> {
  const accountsConfig = requireAccountsConfig(config);
  const capsule = await fetchControlJson(
    accountsConfig.baseUrl,
    takosumiCapsulePath(capsuleId),
    { method: "GET" },
    accountsConfig,
  );
  if (capsule.status >= 400) return capsule;
  if (
    readString(readRecord(capsule.body?.capsule)?.id) !== capsuleId ||
    (workspaceId &&
      readString(readRecord(capsule.body?.capsule)?.workspaceId) !== workspaceId)
  ) {
    return { status: 404, body: { error: "Capsule not found" } };
  }
  const planned = await fetchControlJson(
    accountsConfig.baseUrl,
    takosumiCapsuleDestroyPlanPath(capsuleId),
    {
      method: "POST",
      body: JSON.stringify(reason ? { reason } : {}),
    },
    accountsConfig,
  );
  if (planned.status >= 400) return planned;
  const run = readRecord(planned.body?.run);
  const runId = readString(run?.id);
  if (!runId) {
    throw new Error("canonical destroy plan response is missing run.id");
  }
  if (
    (workspaceId && readString(run?.workspaceId) !== workspaceId) ||
    readString(run?.capsuleId) !== capsuleId
  ) {
    throw new Error("canonical destroy plan belongs to another Workspace or Capsule");
  }
  return {
    // DELETE is a plan-producing asynchronous facade even though the
    // canonical destroy-plan endpoint itself returns 201.
    status: 202,
    body: {
      ...planned.body,
      expected: exactPlanReference({
        workspaceId,
        capsuleId,
        runId,
      }),
    },
  };
}
