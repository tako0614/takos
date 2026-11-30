import {
  BadGatewayError,
  ServiceUnavailableError,
} from "@takos/worker-platform-utils/errors";
import type { Env } from "../../../../shared/types/index.ts";
import { takosumiSessionApiUrl } from "../../takosumi-control-paths.ts";

export const DEFAULT_ENVIRONMENT = "production";

export type InstallableAppInstallEnv = Pick<
  Env,
  | "OIDC_DISCOVERY_URL"
  | "OIDC_ISSUER_URL"
  | "TAKOS_APP_INSTALL_ACCOUNT_ID"
  | "TAKOSUMI_ACCOUNTS_INTERNAL_URL"
  | "TAKOSUMI_ACCOUNTS_TOKEN"
  | "TAKOSUMI_ACCOUNTS_URL"
>;

export type InstallableAppInstallConfig = {
  controlUrl?: string;
  token?: string;
  idempotencyKey?: string;
  headers?: HeadersInit;
  fetch?: InstallableAppFetch;
  accountId?: string;
};

export type InstallableAppAccountsConfig = {
  baseUrl: string;
  token?: string;
  subjectId?: string;
  headers?: HeadersInit;
  fetch?: InstallableAppFetch;
};

type InstallableAppFetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export const installableAppInstallDeps: {
  fetch: InstallableAppFetch;
  sleep: (milliseconds: number) => Promise<void>;
} = {
  fetch: (input, init) => fetch(input, init),
  sleep: (milliseconds) =>
    new Promise((resolve) => setTimeout(resolve, milliseconds)),
};

export type InstallableAppUpstreamResponse = {
  status: number;
  body: Record<string, unknown> | null;
};

export function exactPlanReference(input: {
  workspaceId?: string;
  sourceId?: string;
  capsuleId: string;
  runId: string;
}): Record<string, unknown> {
  return {
    ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
    ...(input.sourceId ? { sourceId: input.sourceId } : {}),
    capsuleId: input.capsuleId,
    runId: input.runId,
  };
}

export function readRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function readString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function normalizeHttpUrl(value: string, field: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new ServiceUnavailableError(`${field} must be an absolute HTTP URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ServiceUnavailableError(`${field} must use http or https`);
  }
  if (parsed.username || parsed.password) {
    throw new ServiceUnavailableError(`${field} must not include credentials`);
  }
  return parsed.toString();
}

export function requireControlUrl(config: InstallableAppInstallConfig): string {
  if (!config.controlUrl) {
    throw new ServiceUnavailableError(
      "Third-party canonical Capsule API is not configured",
    );
  }
  return config.controlUrl;
}

export function requireAccountsConfig(
  config: InstallableAppAccountsConfig | null,
): InstallableAppAccountsConfig {
  if (!config) {
    throw new ServiceUnavailableError(
      "Takosumi canonical Capsule API is not configured",
    );
  }
  return config;
}

async function readResponseBody(
  response: Response,
): Promise<Record<string, unknown> | null> {
  const text = await response.text();
  if (!text.trim()) return null;
  try {
    const parsed = JSON.parse(text) as unknown;
    return readRecord(parsed) ?? { value: parsed };
  } catch {
    return { error: text.length > 400 ? `${text.slice(0, 400)}...` : text };
  }
}

function requestHeaders(
  config: { token?: string; headers?: HeadersInit },
  json = false,
): Headers {
  const headers = new Headers(config.headers);
  headers.set("accept", "application/json");
  if (json) headers.set("content-type", "application/json");
  if (config.token?.trim()) {
    headers.set("authorization", `Bearer ${config.token.trim()}`);
  }
  return headers;
}

export async function fetchControlJson(
  baseUrl: string,
  path: string,
  init: RequestInit,
  config: {
    token?: string;
    headers?: HeadersInit;
    fetch?: InstallableAppFetch;
  },
): Promise<InstallableAppUpstreamResponse> {
  const headers = requestHeaders(
    config,
    init.body !== undefined ||
      init.method === "POST" ||
      init.method === "PATCH",
  );
  for (const [name, value] of new Headers(init.headers))
    headers.set(name, value);
  let response: Response;
  try {
    response = await (config.fetch ?? installableAppInstallDeps.fetch)(
      path ? takosumiSessionApiUrl(baseUrl, path) : new URL(baseUrl),
      { ...init, headers },
    );
  } catch {
    throw new BadGatewayError("Failed to reach Takosumi canonical control API");
  }
  return { status: response.status, body: await readResponseBody(response) };
}
