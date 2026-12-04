/**
 * Bounded live search across configured Workspace MCP Registry sources.
 *
 * This is intentionally a live-search foundation, not a catalog or trust
 * service. The Registry v0.1 `search` parameter is a server-name substring
 * match; cached full-text aggregation across title/description/provider is a
 * separate future concern. Registry provenance never implies connector safety.
 */

import { z } from "zod";
import type { Env } from "../../../../shared/types/index.ts";
import type { SqlDatabaseLike } from "../../../../infra/db/client.ts";
import { BadRequestError } from "@takos/worker-platform-utils/errors";
import {
  assertAllowedMcpEndpointUrl,
  getMcpEndpointUrlOptions,
} from "./validation.ts";
import { decryptToken } from "./crypto.ts";
import {
  listMcpRegistrySources,
  type McpRegistrySourceKind,
  type McpRegistrySourceRecord,
  registryAuthSalt,
  validateAuthHeaderName,
} from "./registry-source-store.ts";

export {
  createMcpRegistrySource,
  CUSTOM_MCP_REGISTRY_SOURCE_KINDS,
  deleteMcpRegistrySource,
  listMcpRegistrySources,
  MCP_REGISTRY_AUTH_TYPES,
  normalizeMcpRegistryBaseUrl,
  OFFICIAL_MCP_REGISTRY_BASE_URL,
  OFFICIAL_MCP_REGISTRY_SOURCE_ID,
  updateMcpRegistrySource,
} from "./registry-source-store.ts";
export type {
  CustomMcpRegistrySourceKind,
  McpRegistryAuthType,
  McpRegistrySourceInput,
  McpRegistrySourceKind,
  McpRegistrySourcePatch,
  McpRegistrySourceRecord,
} from "./registry-source-store.ts";

const REGISTRY_SEARCH_TIMEOUT_MS = 8_000;
const REGISTRY_SEARCH_MAX_RESPONSE_BYTES = 1024 * 1024;
const REGISTRY_SEARCH_RESULT_LIMIT = 50;
const REGISTRY_SEARCH_MAX_CONCURRENCY = 4;

export interface McpRegistryCandidateProvenance {
  sourceId: string;
  sourceName: string;
  sourceKind: McpRegistrySourceKind | "server_card";
  baseUrl: string;
  priority: number;
  preview: boolean;
  bestEffort: boolean;
  serverName: string;
  serverVersion: string;
  cardUrl?: string;
}

export interface McpRegistrySearchCandidate {
  name: string;
  title: string | null;
  description: string | null;
  version: string;
  url: string | null;
  transport: "streamable-http" | "package";
  repositoryUrl: string | null;
  repositorySubfolder: string | null;
  requiresConfiguration: boolean;
  packages: McpRegistryPackage[];
  provenance: McpRegistryCandidateProvenance[];
}

export interface McpRegistryPackage {
  registryType: "npm" | "oci";
  registryBaseUrl: string | null;
  identifier: string;
  version: string | null;
  fileSha256: string | null;
  transportType: string;
  transportUrl: string | null;
  runtimeHint: string | null;
  requiresConfiguration: boolean;
}

export interface McpRegistrySearchFailure {
  sourceId: string;
  sourceName: string;
  sourceKind: McpRegistrySourceKind;
  code:
    | "egress_unavailable"
    | "timeout"
    | "redirect"
    | "http_error"
    | "response_too_large"
    | "invalid_response"
    | "credentials_required"
    | "network_error";
  message: string;
  status: number | null;
}

export interface McpRegistrySearchResult {
  query: string;
  candidates: McpRegistrySearchCandidate[];
  sourceResults: Array<{
    sourceId: string;
    sourceName: string;
    matchedServers: number;
    candidateCount: number;
    skippedRemoteCount: number;
  }>;
  sourceFailures: McpRegistrySearchFailure[];
  limitations: {
    mode: "live_best_effort";
    upstreamSearch: "server_name_substring_only";
    cachedFullTextAggregation: false;
    credentialsSupported: true;
  };
}

const registryRemoteSchema = z.object({
  type: z.string().min(1).max(64),
  url: z.string().min(1).max(4096),
  headers: z
    .array(
      z.object({
        name: z.string().max(256).optional(),
        isRequired: z.boolean().optional(),
      }),
    )
    .max(32)
    .optional(),
  variables: z.record(z.string(), z.unknown()).optional(),
});

const registryInputSchema = z.object({
  name: z.string().max(256).optional(),
  isRequired: z.boolean().optional(),
  isSecret: z.boolean().optional(),
});

const registryPackageSchema = z.object({
  registryType: z.string().min(1).max(64),
  registryBaseUrl: z.string().max(4096).optional(),
  identifier: z.string().min(1).max(4096),
  version: z.string().max(256).optional(),
  fileSha256: z.string().max(128).optional(),
  runtimeHint: z.string().max(128).optional(),
  transport: z.object({
    type: z.string().min(1).max(64),
    url: z.string().max(4096).optional(),
  }),
  environmentVariables: z.array(registryInputSchema).max(128).optional(),
  packageArguments: z.array(registryInputSchema).max(128).optional(),
  runtimeArguments: z.array(registryInputSchema).max(128).optional(),
});

const registryServerSchema = z.object({
  name: z.string().min(1).max(512),
  title: z.string().max(512).optional(),
  description: z.string().max(8192).optional(),
  version: z.string().min(1).max(256),
  remotes: z.array(registryRemoteSchema).max(32).optional(),
  packages: z.array(registryPackageSchema).max(32).optional(),
  repository: z
    .object({
      url: z.string().max(4096).optional(),
      subfolder: z.string().max(1024).optional(),
    })
    .optional(),
});

const registrySearchResponseSchema = z.object({
  servers: z.array(z.object({ server: registryServerSchema })).max(100),
  metadata: z
    .object({
      count: z.number().int().nonnegative().optional(),
      nextCursor: z.string().max(2048).optional(),
    })
    .optional(),
});

class RegistrySearchError extends Error {
  constructor(
    readonly code: McpRegistrySearchFailure["code"],
    message: string,
    readonly status: number | null = null,
  ) {
    super(message);
  }
}

function registrySearchUrl(
  source: McpRegistrySourceRecord,
  query: string,
): URL {
  const base = source.baseUrl.endsWith("/")
    ? source.baseUrl
    : `${source.baseUrl}/`;
  const url = new URL("v0.1/servers", base);
  url.searchParams.set("search", query);
  url.searchParams.set("version", "latest");
  url.searchParams.set("limit", String(REGISTRY_SEARCH_RESULT_LIMIT));
  return url;
}

async function boundedResponseText(
  response: Response,
  maxBytes: number,
): Promise<string> {
  const contentLength = response.headers.get("content-length");
  if (
    contentLength &&
    Number.isFinite(Number(contentLength)) &&
    Number(contentLength) > maxBytes
  ) {
    throw new RegistrySearchError(
      "response_too_large",
      "MCP Registry response exceeded the size limit",
    );
  }
  if (!response.body) {
    throw new RegistrySearchError(
      "invalid_response",
      "MCP Registry returned an empty response",
    );
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let text = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new RegistrySearchError(
          "response_too_large",
          "MCP Registry response exceeded the size limit",
        );
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return text;
  } finally {
    reader.releaseLock();
  }
}

async function fetchRegistrySearch(
  env: Env,
  spaceId: string,
  source: McpRegistrySourceRecord,
  query: string,
): Promise<z.infer<typeof registrySearchResponseSchema>> {
  const urlOptions = getMcpEndpointUrlOptions(env);
  const url = registrySearchUrl(source, query);
  assertAllowedMcpEndpointUrl(url.toString(), urlOptions, "MCP Registry");

  const signal = AbortSignal.timeout(REGISTRY_SEARCH_TIMEOUT_MS);
  const publicHeaders = new Headers({ Accept: "application/json" });
  if (source.authType !== "none") {
    const masterSecret = env.ENCRYPTION_KEY?.trim();
    if (!masterSecret || !source.authSecretCiphertext) {
      throw new RegistrySearchError(
        "credentials_required",
        "MCP Registry credential is not configured",
      );
    }
    let secret: string;
    try {
      secret = await decryptToken(
        source.authSecretCiphertext,
        masterSecret,
        registryAuthSalt(source.id),
      );
    } catch {
      throw new RegistrySearchError(
        "credentials_required",
        "MCP Registry credential could not be decrypted",
      );
    }
    if (source.authType === "bearer") {
      publicHeaders.set("Authorization", `Bearer ${secret}`);
    } else {
      publicHeaders.set(validateAuthHeaderName(source.authHeaderName), secret);
    }
  }
  let response: Response;
  try {
    if (env.TAKOS_EGRESS) {
      const egressHeaders = new Headers(publicHeaders);
      egressHeaders.set("X-Takos-Space-Id", spaceId);
      egressHeaders.set("X-Takos-Egress-Mode", "mcp-registry-search");
      response = await env.TAKOS_EGRESS.fetch(url, {
        method: "GET",
        headers: egressHeaders,
        redirect: "manual",
        credentials: "omit",
        signal,
      });
    } else {
      if (env.ENVIRONMENT !== "development") {
        throw new RegistrySearchError(
          "egress_unavailable",
          "Safe MCP Registry egress is unavailable",
        );
      }
      response = await fetch(url, {
        method: "GET",
        headers: publicHeaders,
        redirect: "manual",
        credentials: "omit",
        signal,
      });
    }
  } catch (error) {
    if (error instanceof RegistrySearchError) throw error;
    if (
      error instanceof DOMException &&
      (error.name === "TimeoutError" || error.name === "AbortError")
    ) {
      throw new RegistrySearchError(
        "timeout",
        "MCP Registry request timed out",
      );
    }
    throw new RegistrySearchError(
      "network_error",
      "MCP Registry request failed",
    );
  }

  if (response.status >= 300 && response.status < 400) {
    throw new RegistrySearchError(
      "redirect",
      "MCP Registry redirects are not followed",
      response.status,
    );
  }
  if (!response.ok) {
    throw new RegistrySearchError(
      "http_error",
      `MCP Registry returned HTTP ${response.status}`,
      response.status,
    );
  }
  const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
  if (
    !contentType.includes("application/json") &&
    !contentType.includes("+json")
  ) {
    throw new RegistrySearchError(
      "invalid_response",
      "MCP Registry response is not JSON",
      response.status,
    );
  }

  const body = await boundedResponseText(
    response,
    REGISTRY_SEARCH_MAX_RESPONSE_BYTES,
  );
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    throw new RegistrySearchError(
      "invalid_response",
      "MCP Registry returned invalid JSON",
      response.status,
    );
  }
  const parsed = registrySearchResponseSchema.safeParse(json);
  if (!parsed.success) {
    throw new RegistrySearchError(
      "invalid_response",
      "MCP Registry response does not match the v0.1 server-list shape",
      response.status,
    );
  }
  return parsed.data;
}

async function mapWithConcurrency<T, R>(
  values: readonly T[],
  concurrency: number,
  mapper: (value: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (values.length === 0) return [];
  const results = new Array<R>(values.length);
  let nextIndex = 0;
  const worker = async () => {
    while (nextIndex < values.length) {
      const index = nextIndex;
      nextIndex += 1;
      results[index] = await mapper(values[index]!, index);
    }
  };
  await Promise.all(
    Array.from(
      { length: Math.min(Math.max(1, concurrency), values.length) },
      () => worker(),
    ),
  );
  return results;
}

function safeRepositoryUrl(rawUrl: string | undefined): string | null {
  if (!rawUrl) return null;
  try {
    const parsed = new URL(rawUrl);
    if (
      parsed.protocol !== "https:" ||
      parsed.username ||
      parsed.password ||
      parsed.hash
    )
      return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function candidateFromRemote(
  env: Env,
  source: McpRegistrySourceRecord,
  server: z.infer<typeof registryServerSchema>,
  remote: z.infer<typeof registryRemoteSchema>,
): McpRegistrySearchCandidate | null {
  if (remote.type !== "streamable-http") return null;
  // Template expansion requires user input and is intentionally outside this
  // direct, credential-free live-search foundation.
  if (remote.url.includes("{") || remote.url.includes("}")) return null;
  let url: URL;
  try {
    url = assertAllowedMcpEndpointUrl(
      remote.url,
      getMcpEndpointUrlOptions(env),
      "MCP server",
    );
  } catch {
    return null;
  }
  if (url.hash) return null;
  const provenance: McpRegistryCandidateProvenance = {
    sourceId: source.id,
    sourceName: source.name,
    sourceKind: source.sourceKind,
    baseUrl: source.baseUrl,
    priority: source.priority,
    preview: source.preview,
    bestEffort: source.bestEffort,
    serverName: server.name,
    serverVersion: server.version,
  };
  return {
    name: server.name,
    title: server.title ?? null,
    description: server.description ?? null,
    version: server.version,
    url: url.toString(),
    transport: "streamable-http",
    repositoryUrl: safeRepositoryUrl(server.repository?.url),
    repositorySubfolder: server.repository?.subfolder ?? null,
    requiresConfiguration:
      (remote.headers?.some((header) => header.isRequired !== false) ??
        false) ||
      Object.keys(remote.variables ?? {}).length > 0,
    packages: packageRecords(server),
    provenance: [provenance],
  };
}

function packageRecords(
  server: z.infer<typeof registryServerSchema>,
): McpRegistryPackage[] {
  return (server.packages ?? []).flatMap((entry) => {
    if (entry.registryType !== "npm" && entry.registryType !== "oci") {
      return [];
    }
    return [
      {
        registryType: entry.registryType,
        registryBaseUrl: safeRepositoryUrl(entry.registryBaseUrl),
        identifier: entry.identifier,
        version: entry.version ?? null,
        fileSha256: entry.fileSha256 ?? null,
        transportType: entry.transport.type,
        transportUrl: entry.transport.url ?? null,
        runtimeHint: entry.runtimeHint ?? null,
        requiresConfiguration: [
          ...(entry.environmentVariables ?? []),
          ...(entry.packageArguments ?? []),
          ...(entry.runtimeArguments ?? []),
        ].some((input) => input.isRequired !== false),
      },
    ];
  });
}

function candidateFromPackages(
  source: McpRegistrySourceRecord,
  server: z.infer<typeof registryServerSchema>,
): McpRegistrySearchCandidate | null {
  const packages = packageRecords(server);
  if (packages.length === 0) return null;
  return {
    name: server.name,
    title: server.title ?? null,
    description: server.description ?? null,
    version: server.version,
    url: null,
    transport: "package",
    repositoryUrl: safeRepositoryUrl(server.repository?.url),
    repositorySubfolder: server.repository?.subfolder ?? null,
    requiresConfiguration: packages.some(
      (entry) => entry.requiresConfiguration,
    ),
    packages,
    provenance: [
      {
        sourceId: source.id,
        sourceName: source.name,
        sourceKind: source.sourceKind,
        baseUrl: source.baseUrl,
        priority: source.priority,
        preview: source.preview,
        bestEffort: source.bestEffort,
        serverName: server.name,
        serverVersion: server.version,
      },
    ],
  };
}

export async function searchMcpRegistrySources(
  dbBinding: SqlDatabaseLike,
  env: Env,
  params: { spaceId: string; query: string },
): Promise<McpRegistrySearchResult> {
  const query = params.query.trim();
  if (query.length < 1 || query.length > 256) {
    throw new BadRequestError("q must be between 1 and 256 characters");
  }

  const sources = (
    await listMcpRegistrySources(dbBinding, params.spaceId)
  ).filter((source) => source.enabled);
  const outcomes = await mapWithConcurrency(
    sources,
    REGISTRY_SEARCH_MAX_CONCURRENCY,
    async (source) => {
      try {
        const response = await fetchRegistrySearch(
          env,
          params.spaceId,
          source,
          query,
        );
        const candidates: McpRegistrySearchCandidate[] = [];
        let remoteCount = 0;
        for (const entry of response.servers) {
          for (const remote of entry.server.remotes ?? []) {
            remoteCount += 1;
            const candidate = candidateFromRemote(
              env,
              source,
              entry.server,
              remote,
            );
            if (candidate) candidates.push(candidate);
          }
          const packageCandidate = candidateFromPackages(source, entry.server);
          if (packageCandidate) candidates.push(packageCandidate);
        }
        return {
          source,
          response,
          candidates,
          remoteCount,
          failure: null,
        };
      } catch (error) {
        const failure =
          error instanceof RegistrySearchError
            ? error
            : new RegistrySearchError(
                "network_error",
                "MCP Registry request failed",
              );
        return {
          source,
          response: null,
          candidates: [] as McpRegistrySearchCandidate[],
          remoteCount: 0,
          failure,
        };
      }
    },
  );

  const candidateMap = new Map<string, McpRegistrySearchCandidate>();
  const sourceResults: McpRegistrySearchResult["sourceResults"] = [];
  const sourceFailures: McpRegistrySearchFailure[] = [];
  for (const outcome of outcomes) {
    if (outcome.failure) {
      sourceFailures.push({
        sourceId: outcome.source.id,
        sourceName: outcome.source.name,
        sourceKind: outcome.source.sourceKind,
        code: outcome.failure.code,
        message: outcome.failure.message,
        status: outcome.failure.status,
      });
      continue;
    }
    sourceResults.push({
      sourceId: outcome.source.id,
      sourceName: outcome.source.name,
      matchedServers: outcome.response?.servers.length ?? 0,
      candidateCount: outcome.candidates.length,
      skippedRemoteCount: Math.max(
        0,
        outcome.remoteCount -
          outcome.candidates.filter(
            (candidate) => candidate.transport === "streamable-http",
          ).length,
      ),
    });
    for (const candidate of outcome.candidates) {
      const candidateKey =
        candidate.url ?? `package:${candidate.name}@${candidate.version}`;
      const existing = candidateMap.get(candidateKey);
      if (!existing) {
        candidateMap.set(candidateKey, candidate);
        continue;
      }
      for (const provenance of candidate.provenance) {
        if (
          !existing.provenance.some(
            (item) =>
              item.sourceId === provenance.sourceId &&
              item.serverName === provenance.serverName &&
              item.serverVersion === provenance.serverVersion,
          )
        ) {
          existing.provenance.push(provenance);
        }
      }
      existing.requiresConfiguration ||= candidate.requiresConfiguration;
      for (const packageEntry of candidate.packages) {
        if (
          !existing.packages.some(
            (entry) =>
              entry.registryType === packageEntry.registryType &&
              entry.identifier === packageEntry.identifier &&
              entry.version === packageEntry.version,
          )
        ) {
          existing.packages.push(packageEntry);
        }
      }
    }
  }

  const candidates = [...candidateMap.values()];
  for (const candidate of candidates) {
    candidate.provenance.sort(
      (a, b) =>
        b.priority - a.priority || a.sourceName.localeCompare(b.sourceName),
    );
  }
  candidates.sort((a, b) => {
    const aPriority = a.provenance[0]?.priority ?? 0;
    const bPriority = b.provenance[0]?.priority ?? 0;
    return (
      bPriority - aPriority ||
      (a.title ?? a.name).localeCompare(b.title ?? b.name)
    );
  });

  return {
    query,
    candidates,
    sourceResults,
    sourceFailures,
    limitations: {
      mode: "live_best_effort",
      upstreamSearch: "server_name_substring_only",
      cachedFullTextAggregation: false,
      credentialsSupported: true,
    },
  };
}
