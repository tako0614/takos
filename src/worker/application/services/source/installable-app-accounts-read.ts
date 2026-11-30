import { readEnvString } from "./featured-app-validation.ts";
import {
  fetchCapsuleWorkloadServices,
  projectCapsuleUiSurfaceServices,
  type CapsuleWorkloadServiceSummary,
} from "./takosumi-workload-services.ts";
import {
  takosumiAppsPath,
  takosumiCapsulePath,
  takosumiSessionApiUrl,
  takosumiSourcesPath,
  takosumiWorkspaceCapsulesPath,
  takosumiWorkspaceUiSurfacesPath,
} from "../takosumi-control-paths.ts";
import {
  DEFAULT_ENVIRONMENT,
  fetchControlJson,
  normalizeHttpUrl,
  readRecord,
  readString,
  requireAccountsConfig,
  type InstallableAppAccountsConfig,
  type InstallableAppInstallEnv,
  type InstallableAppUpstreamResponse,
} from "./installable-app-upstream.ts";

const PROJECTION_PAGE_LIMIT = 100;

export function resolveInstallableAppAccountsConfig(
  env: InstallableAppInstallEnv,
): InstallableAppAccountsConfig | null {
  const baseUrl =
    readEnvString(env.TAKOSUMI_ACCOUNTS_INTERNAL_URL) ??
    readEnvString(env.TAKOSUMI_ACCOUNTS_URL) ??
    readEnvString(env.OIDC_DISCOVERY_URL) ??
    readEnvString(env.OIDC_ISSUER_URL);
  if (!baseUrl) return null;
  return {
    baseUrl: normalizeHttpUrl(baseUrl, "TAKOSUMI_ACCOUNTS_URL"),
    ...(readEnvString(env.TAKOSUMI_ACCOUNTS_TOKEN)
      ? { token: readEnvString(env.TAKOSUMI_ACCOUNTS_TOKEN) }
      : {}),
  };
}

function canonicalStatus(value: unknown): string {
  return readString(value) ?? "unknown";
}

function localCapsuleDto(
  capsule: Record<string, unknown>,
  source: Record<string, unknown> | null,
  services?: readonly unknown[],
): Record<string, unknown> {
  const capsuleId = readString(capsule.id);
  return {
    capsule_id: capsuleId,
    app_id: readString(capsule.name),
    name: readString(capsule.name),
    status: canonicalStatus(capsule.status),
    environment: readString(capsule.environment) ?? DEFAULT_ENVIRONMENT,
    source: source
      ? {
          type: "git",
          url: readString(source.url),
          ref: readString(source.defaultRef),
        }
      : null,
    created_at: readString(capsule.createdAt),
    updated_at: readString(capsule.updatedAt),
    ...(services ? { services } : {}),
  };
}

async function workspaceSourcesPage(
  workspaceId: string,
  config: InstallableAppAccountsConfig,
): Promise<InstallableAppUpstreamResponse> {
  const url = takosumiSessionApiUrl(config.baseUrl, takosumiSourcesPath());
  url.searchParams.set("workspaceId", workspaceId);
  url.searchParams.set("limit", String(PROJECTION_PAGE_LIMIT));
  return await fetchControlJson(
    url.toString(),
    "",
    { method: "GET" },
    config,
  );
}

async function workspaceUiSurfacesPage(
  workspaceId: string,
  config: InstallableAppAccountsConfig,
): Promise<InstallableAppUpstreamResponse> {
  const url = takosumiSessionApiUrl(
    config.baseUrl,
    takosumiWorkspaceUiSurfacesPath(workspaceId),
  );
  url.searchParams.set("limit", String(PROJECTION_PAGE_LIMIT));
  return await fetchControlJson(
    url.toString(),
    "",
    { method: "GET" },
    config,
  );
}

function sourcesById(
  body: Record<string, unknown> | null,
  workspaceId: string,
): Map<string, Record<string, unknown>> {
  const sources = Array.isArray(body?.sources) ? body.sources : [];
  const entries = sources.flatMap((value) => {
    const source = readRecord(value);
    const id = readString(source?.id);
    return source &&
        id &&
        readString(source.workspaceId) === workspaceId
      ? [[id, source] as const]
      : [];
  });
  return new Map(entries);
}

function servicesByCapsuleId(
  body: Record<string, unknown> | null,
  workspaceId: string,
): Map<string, CapsuleWorkloadServiceSummary[]> {
  const grouped = new Map<string, CapsuleWorkloadServiceSummary[]>();
  for (const projected of projectCapsuleUiSurfaceServices(body, workspaceId)) {
    const services = grouped.get(projected.capsuleId) ?? [];
    services.push(projected.service);
    grouped.set(projected.capsuleId, services);
  }
  for (const services of grouped.values()) {
    services.sort(
      (left, right) =>
        left.capability.localeCompare(right.capability) ||
        left.id.localeCompare(right.id),
    );
  }
  return grouped;
}

async function listInstallableAppCapsuleProjection(
  workspaceId: string | undefined,
  config: InstallableAppAccountsConfig | null,
  includeServices: boolean,
): Promise<InstallableAppUpstreamResponse> {
  const accountsConfig = requireAccountsConfig(config);
  if (!workspaceId) {
    const page = await fetchControlJson(
      accountsConfig.baseUrl,
      takosumiAppsPath(),
      { method: "GET" },
      accountsConfig,
    );
    if (page.status >= 400) return page;
    if (!Array.isArray(page.body?.apps)) {
      throw new Error("Takosumi apps response is missing apps");
    }
    return {
      status: page.status,
      body: {
        capsules: page.body.apps.flatMap((value) => {
          const app = readRecord(value);
          const capsuleId = readString(app?.capsuleId);
          return app && capsuleId ? [{
            capsule_id: capsuleId,
            app_id: readString(app.name),
            name: readString(app.displayName) ?? readString(app.name),
            status: readString(app.state),
            role: app.role,
            owner_display_name: app.ownerDisplayName,
            primary_action: app.primaryAction,
            ...(includeServices ? { services: [] } : {}),
          }] : [];
        }),
        ...(readString(page.body?.nextCursor)
          ? { nextCursor: readString(page.body?.nextCursor) } : {}),
      },
    };
  }
  const url = takosumiSessionApiUrl(
    accountsConfig.baseUrl,
    takosumiWorkspaceCapsulesPath(workspaceId),
  );
  url.searchParams.set("includeDestroyed", "false");
  url.searchParams.set("limit", String(PROJECTION_PAGE_LIMIT));
  const [capsulePage, sourcePage, uiSurfacePage] = await Promise.all([
    fetchControlJson(
      url.toString(),
      "",
      { method: "GET" },
      accountsConfig,
    ),
    workspaceSourcesPage(workspaceId, accountsConfig),
    includeServices
      ? workspaceUiSurfacesPage(workspaceId, accountsConfig)
      : Promise.resolve({
          status: 200,
          body: { interfaces: [] },
        } satisfies InstallableAppUpstreamResponse),
  ]);
  if (capsulePage.status >= 400) return capsulePage;
  const capsules = Array.isArray(capsulePage.body?.capsules)
    ? capsulePage.body.capsules
        .map(readRecord)
        .filter((row): row is Record<string, unknown> => row !== null)
    : [];
  const sourceIndex =
    sourcePage.status < 400
      ? sourcesById(sourcePage.body, workspaceId)
      : new Map<string, Record<string, unknown>>();
  const serviceIndex =
    includeServices && uiSurfacePage.status < 400
      ? servicesByCapsuleId(uiSurfacePage.body, workspaceId)
      : new Map<string, CapsuleWorkloadServiceSummary[]>();
  const rows = capsules.map((capsule) => {
    const capsuleId = readString(capsule.id);
    const sourceId = readString(capsule.sourceId);
    return localCapsuleDto(
      capsule,
      sourceId ? (sourceIndex.get(sourceId) ?? null) : null,
      includeServices && capsuleId
        ? (serviceIndex.get(capsuleId) ?? [])
        : undefined,
    );
  });
  const nextCursor = readString(capsulePage.body?.nextCursor);
  return {
    status: capsulePage.status,
    body: {
      capsules: rows,
      ...(nextCursor ? { nextCursor } : {}),
    },
  };
}

export async function listInstallableAppCapsules(
  workspaceId: string | undefined,
  config: InstallableAppAccountsConfig | null,
): Promise<InstallableAppUpstreamResponse> {
  return await listInstallableAppCapsuleProjection(
    workspaceId,
    config,
    false,
  );
}

export async function listInstallableAppCapsulesWithServices(
  workspaceId: string | undefined,
  config: InstallableAppAccountsConfig | null,
): Promise<InstallableAppUpstreamResponse> {
  return await listInstallableAppCapsuleProjection(
    workspaceId,
    config,
    true,
  );
}

export async function listInstallableAppCapsuleServices(
  capsuleId: string,
  workspaceId: string | undefined,
  config: InstallableAppAccountsConfig | null,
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
  const services = workspaceId
    ? await fetchCapsuleWorkloadServices(capsuleId, workspaceId, accountsConfig)
    : [];
  return {
    status: 200,
    body: { capsule_id: capsuleId, services },
  };
}
