import { and, asc, desc, eq, ne } from "drizzle-orm";
import type { Env } from "../../../../shared/types/index.ts";
import type { SqlDatabaseLike } from "../../../../infra/db/client.ts";
import type {
  InsertOf,
  SelectOf,
} from "../../../../shared/types/drizzle-utils.ts";
import { getDb, mcpRegistrySources } from "../../../../infra/db/index.ts";
import { generateId } from "../../../../shared/utils/index.ts";
import {
  BadRequestError,
  ConflictError,
} from "@takos/worker-platform-utils/errors";
import {
  assertAllowedMcpEndpointUrl,
  getMcpEndpointUrlOptions,
} from "./validation.ts";
import { encryptToken } from "./crypto.ts";

export const OFFICIAL_MCP_REGISTRY_SOURCE_ID = "official-mcp-registry";
export const OFFICIAL_MCP_REGISTRY_BASE_URL =
  "https://registry.modelcontextprotocol.io";

const MAX_CUSTOM_SOURCES_PER_WORKSPACE = 16;

export const CUSTOM_MCP_REGISTRY_SOURCE_KINDS = [
  "organization",
  "community",
  "custom",
] as const;

export type CustomMcpRegistrySourceKind =
  (typeof CUSTOM_MCP_REGISTRY_SOURCE_KINDS)[number];
export type McpRegistrySourceKind = "official" | CustomMcpRegistrySourceKind;
export const MCP_REGISTRY_AUTH_TYPES = ["none", "bearer", "header"] as const;
export type McpRegistryAuthType = (typeof MCP_REGISTRY_AUTH_TYPES)[number];

export interface McpRegistrySourceRecord {
  id: string;
  spaceId: string | null;
  name: string;
  baseUrl: string;
  sourceKind: McpRegistrySourceKind;
  authType: McpRegistryAuthType;
  authHeaderName: string | null;
  credentialConfigured: boolean;
  /** Encrypted at rest and deliberately omitted by every route serializer. */
  authSecretCiphertext: string | null;
  enabled: boolean;
  priority: number;
  readOnly: boolean;
  preview: boolean;
  bestEffort: boolean;
  verificationStatus: "not_assessed";
  securityStatus: "not_assessed";
  createdAt: string | null;
  updatedAt: string | null;
}

export interface McpRegistrySourceInput {
  name: string;
  baseUrl: string;
  sourceKind?: CustomMcpRegistrySourceKind;
  enabled?: boolean;
  priority?: number;
  authType?: McpRegistryAuthType;
  authHeaderName?: string;
  authSecret?: string;
  /** Internal import-only escape hatch. Missing credentials force disabled. */
  allowMissingCredential?: boolean;
}

export interface McpRegistrySourcePatch {
  name?: string;
  baseUrl?: string;
  sourceKind?: CustomMcpRegistrySourceKind;
  enabled?: boolean;
  priority?: number;
  authType?: McpRegistryAuthType;
  authHeaderName?: string | null;
  authSecret?: string;
  /** Internal import-only escape hatch. Missing credentials force disabled. */
  allowMissingCredential?: boolean;
}

function officialSource(
  spaceId: string,
  preference?: SelectOf<typeof mcpRegistrySources>,
): McpRegistrySourceRecord {
  return {
    id: OFFICIAL_MCP_REGISTRY_SOURCE_ID,
    spaceId,
    name: "Official MCP Registry",
    baseUrl: OFFICIAL_MCP_REGISTRY_BASE_URL,
    sourceKind: "official",
    authType: "none",
    authHeaderName: null,
    credentialConfigured: false,
    authSecretCiphertext: null,
    enabled: preference?.enabled ?? true,
    priority: 100,
    readOnly: true,
    // The Official MCP Registry currently describes itself as preview and
    // provides no availability/durability guarantee. This label is not a
    // connector verification or security assertion.
    preview: true,
    bestEffort: true,
    verificationStatus: "not_assessed",
    securityStatus: "not_assessed",
    createdAt: preference?.createdAt ?? null,
    updatedAt: preference?.updatedAt ?? null,
  };
}

function mapCustomSource(
  row: SelectOf<typeof mcpRegistrySources>,
): McpRegistrySourceRecord {
  const sourceKind = CUSTOM_MCP_REGISTRY_SOURCE_KINDS.includes(
    row.sourceKind as CustomMcpRegistrySourceKind,
  )
    ? (row.sourceKind as CustomMcpRegistrySourceKind)
    : "custom";
  return {
    id: row.id,
    spaceId: row.accountId,
    name: row.name,
    baseUrl: row.baseUrl,
    sourceKind,
    authType: MCP_REGISTRY_AUTH_TYPES.includes(
      row.authType as McpRegistryAuthType,
    )
      ? (row.authType as McpRegistryAuthType)
      : "none",
    authHeaderName: row.authHeaderName ?? null,
    credentialConfigured: Boolean(row.authSecret),
    authSecretCiphertext: row.authSecret ?? null,
    enabled: row.enabled,
    priority: row.priority,
    readOnly: false,
    preview: false,
    bestEffort: true,
    verificationStatus: "not_assessed",
    securityStatus: "not_assessed",
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function validateName(value: string): string {
  const normalized = value.trim();
  if (normalized.length < 1 || normalized.length > 120) {
    throw new BadRequestError("name must be between 1 and 120 characters");
  }
  return normalized;
}

function validatePriority(value: number): number {
  if (!Number.isInteger(value) || value < -1000 || value > 1000) {
    throw new BadRequestError(
      "priority must be an integer between -1000 and 1000",
    );
  }
  return value;
}

function validateCustomSourceKind(value: string): CustomMcpRegistrySourceKind {
  if (
    !CUSTOM_MCP_REGISTRY_SOURCE_KINDS.includes(
      value as CustomMcpRegistrySourceKind,
    )
  ) {
    throw new BadRequestError(
      "source_kind must be organization, community, or custom",
    );
  }
  return value as CustomMcpRegistrySourceKind;
}

function validateAuthType(value: string): McpRegistryAuthType {
  if (!MCP_REGISTRY_AUTH_TYPES.includes(value as McpRegistryAuthType)) {
    throw new BadRequestError("auth_type must be none, bearer, or header");
  }
  return value as McpRegistryAuthType;
}

const HEADER_NAME_PATTERN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,128}$/;
const FORBIDDEN_REGISTRY_AUTH_HEADERS = new Set([
  "authorization",
  "connection",
  "content-length",
  "cookie",
  "host",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

export function validateAuthHeaderName(value: string | null | undefined): string {
  const normalized = value?.trim() ?? "";
  if (
    !HEADER_NAME_PATTERN.test(normalized) ||
    FORBIDDEN_REGISTRY_AUTH_HEADERS.has(normalized.toLowerCase()) ||
    normalized.toLowerCase().startsWith("x-takos-")
  ) {
    throw new BadRequestError(
      "auth_header_name must be a safe HTTP header name; use bearer auth for Authorization",
    );
  }
  return normalized;
}

function validateAuthSecret(value: string): string {
  if (value.length < 1 || value.length > 4096 || /[\r\n]/.test(value)) {
    throw new BadRequestError(
      "auth_secret must be between 1 and 4096 characters without line breaks",
    );
  }
  return value;
}

export function registryAuthSalt(sourceId: string): string {
  return `mcp:registry-source:auth:${sourceId}`;
}

async function encryptRegistryAuthSecret(
  env: Env,
  sourceId: string,
  secret: string,
): Promise<string> {
  const masterSecret = env.ENCRYPTION_KEY?.trim();
  if (!masterSecret) {
    throw new BadRequestError(
      "Registry credentials require ENCRYPTION_KEY to be configured",
    );
  }
  return await encryptToken(
    validateAuthSecret(secret),
    masterSecret,
    registryAuthSalt(sourceId),
  );
}

export function normalizeMcpRegistryBaseUrl(rawUrl: string, env: Env): string {
  if (rawUrl.length > 2048) {
    throw new BadRequestError("base_url is too long");
  }
  let parsed: URL;
  try {
    parsed = assertAllowedMcpEndpointUrl(
      rawUrl,
      getMcpEndpointUrlOptions(env),
      "MCP Registry source",
    );
  } catch (error) {
    throw new BadRequestError(
      error instanceof Error ? error.message : "base_url is invalid",
    );
  }
  if (parsed.search || parsed.hash) {
    throw new BadRequestError("base_url must not include a query or fragment");
  }
  if (env.ENVIRONMENT !== "development" && parsed.port) {
    throw new BadRequestError(
      "base_url must use the default HTTPS port in production",
    );
  }
  parsed.pathname = parsed.pathname.replace(/\/+$/, "") || "/";
  return parsed.toString().replace(/\/$/, "");
}

export async function listMcpRegistrySources(
  dbBinding: SqlDatabaseLike,
  spaceId: string,
): Promise<McpRegistrySourceRecord[]> {
  const db = getDb(dbBinding);
  const rows = await db
    .select()
    .from(mcpRegistrySources)
    .where(eq(mcpRegistrySources.accountId, spaceId))
    .orderBy(desc(mcpRegistrySources.priority), asc(mcpRegistrySources.name))
    .all();
  const officialPreference = rows.find(
    (row) => row.baseUrl === OFFICIAL_MCP_REGISTRY_BASE_URL,
  );
  const customRows = rows.filter(
    (row) => row.baseUrl !== OFFICIAL_MCP_REGISTRY_BASE_URL,
  );
  return [
    officialSource(spaceId, officialPreference),
    ...customRows.map(mapCustomSource),
  ].sort((a, b) => b.priority - a.priority || a.name.localeCompare(b.name));
}

export async function createMcpRegistrySource(
  dbBinding: SqlDatabaseLike,
  env: Env,
  spaceId: string,
  input: McpRegistrySourceInput,
): Promise<McpRegistrySourceRecord> {
  const db = getDb(dbBinding);
  const name = validateName(input.name);
  const baseUrl = normalizeMcpRegistryBaseUrl(input.baseUrl, env);
  if (baseUrl === OFFICIAL_MCP_REGISTRY_BASE_URL) {
    throw new ConflictError(
      "The Official MCP Registry is already available as a read-only source",
    );
  }
  const sourceKind = validateCustomSourceKind(input.sourceKind ?? "custom");
  const priority = validatePriority(input.priority ?? 0);
  const authType = validateAuthType(input.authType ?? "none");
  const authHeaderName =
    authType === "header" ? validateAuthHeaderName(input.authHeaderName) : null;
  if (
    authType !== "none" &&
    !input.authSecret &&
    !(input.allowMissingCredential && input.enabled === false)
  ) {
    throw new BadRequestError(
      "auth_secret is required when Registry authentication is enabled",
    );
  }

  const existingRows = await db
    .select({ id: mcpRegistrySources.id })
    .from(mcpRegistrySources)
    .where(
      and(
        eq(mcpRegistrySources.accountId, spaceId),
        ne(mcpRegistrySources.sourceKind, "official"),
      ),
    )
    .all();
  if (existingRows.length >= MAX_CUSTOM_SOURCES_PER_WORKSPACE) {
    throw new BadRequestError(
      `A Workspace can configure at most ${MAX_CUSTOM_SOURCES_PER_WORKSPACE} custom MCP Registry sources`,
    );
  }
  const duplicate = await db
    .select({ id: mcpRegistrySources.id })
    .from(mcpRegistrySources)
    .where(
      and(
        eq(mcpRegistrySources.accountId, spaceId),
        eq(mcpRegistrySources.baseUrl, baseUrl),
      ),
    )
    .get();
  if (duplicate) {
    throw new ConflictError("MCP Registry source already exists");
  }

  const now = new Date().toISOString();
  const id = generateId(16);
  const authSecret = input.authSecret
    ? await encryptRegistryAuthSecret(env, id, input.authSecret)
    : null;
  await db.insert(mcpRegistrySources).values({
    id,
    accountId: spaceId,
    name,
    baseUrl,
    sourceKind,
    authType,
    authHeaderName,
    authSecret,
    enabled: input.enabled ?? true,
    priority,
    createdAt: now,
    updatedAt: now,
  });
  const created = await db
    .select()
    .from(mcpRegistrySources)
    .where(eq(mcpRegistrySources.id, id))
    .get();
  if (!created) {
    throw new Error("MCP Registry source insert invariant violated");
  }
  return mapCustomSource(created);
}

export async function updateMcpRegistrySource(
  dbBinding: SqlDatabaseLike,
  env: Env,
  spaceId: string,
  sourceId: string,
  patch: McpRegistrySourcePatch,
): Promise<McpRegistrySourceRecord | null> {
  if (sourceId === OFFICIAL_MCP_REGISTRY_SOURCE_ID) {
    if (
      patch.enabled === undefined ||
      patch.name !== undefined ||
      patch.baseUrl !== undefined ||
      patch.sourceKind !== undefined ||
      patch.priority !== undefined ||
      patch.authType !== undefined ||
      patch.authHeaderName !== undefined ||
      patch.authSecret !== undefined
    ) {
      throw new BadRequestError(
        "Only the enabled preference can be changed for the Official MCP Registry source",
      );
    }
    const db = getDb(dbBinding);
    const now = new Date().toISOString();
    await db
      .insert(mcpRegistrySources)
      .values({
        id: generateId(16),
        accountId: spaceId,
        name: "Official MCP Registry",
        baseUrl: OFFICIAL_MCP_REGISTRY_BASE_URL,
        sourceKind: "official",
        enabled: patch.enabled,
        priority: 100,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [mcpRegistrySources.accountId, mcpRegistrySources.baseUrl],
        set: {
          enabled: patch.enabled,
          updatedAt: now,
        },
      });
    const preference = await db
      .select()
      .from(mcpRegistrySources)
      .where(
        and(
          eq(mcpRegistrySources.accountId, spaceId),
          eq(mcpRegistrySources.baseUrl, OFFICIAL_MCP_REGISTRY_BASE_URL),
        ),
      )
      .get();
    return officialSource(spaceId, preference);
  }
  const db = getDb(dbBinding);
  const existing = await db
    .select()
    .from(mcpRegistrySources)
    .where(
      and(
        eq(mcpRegistrySources.id, sourceId),
        eq(mcpRegistrySources.accountId, spaceId),
      ),
    )
    .get();
  if (!existing) return null;

  const update: Partial<InsertOf<typeof mcpRegistrySources>> = {
    updatedAt: new Date().toISOString(),
  };
  if (patch.name !== undefined) update.name = validateName(patch.name);
  if (patch.sourceKind !== undefined) {
    update.sourceKind = validateCustomSourceKind(patch.sourceKind);
  }
  if (patch.enabled !== undefined) update.enabled = patch.enabled;
  if (patch.priority !== undefined) {
    update.priority = validatePriority(patch.priority);
  }
  if (patch.baseUrl !== undefined) {
    const baseUrl = normalizeMcpRegistryBaseUrl(patch.baseUrl, env);
    if (baseUrl === OFFICIAL_MCP_REGISTRY_BASE_URL) {
      throw new ConflictError(
        "The Official MCP Registry is already available as a read-only source",
      );
    }
    const duplicate = await db
      .select({ id: mcpRegistrySources.id })
      .from(mcpRegistrySources)
      .where(
        and(
          eq(mcpRegistrySources.accountId, spaceId),
          eq(mcpRegistrySources.baseUrl, baseUrl),
        ),
      )
      .get();
    if (duplicate && duplicate.id !== sourceId) {
      throw new ConflictError("MCP Registry source already exists");
    }
    update.baseUrl = baseUrl;
  }

  const currentAuthType = validateAuthType(existing.authType ?? "none");
  const nextAuthType = validateAuthType(patch.authType ?? currentAuthType);
  const baseUrlChanged =
    update.baseUrl !== undefined && update.baseUrl !== existing.baseUrl;
  if (
    baseUrlChanged &&
    existing.authSecret &&
    nextAuthType !== "none" &&
    !patch.authSecret
  ) {
    throw new BadRequestError(
      "Changing an authenticated Registry host requires entering the credential again",
    );
  }
  if (
    patch.authType !== undefined &&
    nextAuthType !== "none" &&
    nextAuthType !== currentAuthType &&
    !patch.authSecret
  ) {
    throw new BadRequestError(
      "Changing Registry authentication type requires entering the credential again",
    );
  }
  update.authType = nextAuthType;
  update.authHeaderName =
    nextAuthType === "header"
      ? validateAuthHeaderName(patch.authHeaderName ?? existing.authHeaderName)
      : null;
  if (nextAuthType === "none") {
    update.authSecret = null;
  } else if (patch.authSecret !== undefined) {
    update.authSecret = await encryptRegistryAuthSecret(
      env,
      existing.id,
      patch.authSecret,
    );
  } else if (!existing.authSecret && !patch.allowMissingCredential) {
    throw new BadRequestError(
      "auth_secret is required when Registry authentication is enabled",
    );
  } else if (!existing.authSecret) {
    update.enabled = false;
  }

  await db
    .update(mcpRegistrySources)
    .set(update)
    .where(
      and(
        eq(mcpRegistrySources.id, sourceId),
        eq(mcpRegistrySources.accountId, spaceId),
      ),
    );
  const updated = await db
    .select()
    .from(mcpRegistrySources)
    .where(
      and(
        eq(mcpRegistrySources.id, sourceId),
        eq(mcpRegistrySources.accountId, spaceId),
      ),
    )
    .get();
  return updated ? mapCustomSource(updated) : null;
}

export async function deleteMcpRegistrySource(
  dbBinding: SqlDatabaseLike,
  spaceId: string,
  sourceId: string,
): Promise<boolean> {
  if (sourceId === OFFICIAL_MCP_REGISTRY_SOURCE_ID) {
    throw new BadRequestError(
      "The Official MCP Registry source is virtual and read-only",
    );
  }
  const db = getDb(dbBinding);
  const existing = await db
    .select({ id: mcpRegistrySources.id })
    .from(mcpRegistrySources)
    .where(
      and(
        eq(mcpRegistrySources.id, sourceId),
        eq(mcpRegistrySources.accountId, spaceId),
      ),
    )
    .get();
  if (!existing) return false;
  await db
    .delete(mcpRegistrySources)
    .where(
      and(
        eq(mcpRegistrySources.id, sourceId),
        eq(mcpRegistrySources.accountId, spaceId),
      ),
    );
  return true;
}
