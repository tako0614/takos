import type { Hono } from "hono";
import type { Space } from "../../worker/shared/types/spaces.ts";

export type ApiVariables = Record<string, unknown>;

type JsonEndpoint<
  Input,
  Output,
  Status extends 200 | 201 | 202 | 410 = 200,
> = {
  input: Input;
  output: Output;
  outputFormat: "json";
  status: Status;
};

type LooseEndpoint = {
  input: Record<string, unknown>;
  output: unknown;
  outputFormat: "json";
  status: 200;
};

type ApiRouteParam<Name extends string> = {
  param: Record<Name, string>;
};

type ApiRouteJson<Body> = {
  json: Body;
};

type ApiRouteQuery<Query> = {
  query: Query;
};

type ApiRouteNoBody = {
  json?: never;
};

export interface PrivacyAccessSummaryResponse {
  version: string;
  subject: {
    id: string;
    email: string;
    username: string;
    display_name: string;
  };
  request_status: {
    status: "none" | "pending";
    requested_at?: string;
    request_id?: string;
  };
  available_actions: Array<{
    type: "access" | "export" | "deletion";
    method: string;
    path: string;
  }>;
  lawful_basis_url: string;
  privacy_policy_url: string;
}

export interface DataSubjectExportResponse
  extends PrivacyAccessSummaryResponse {
  exported_at: string;
  account: unknown;
  settings: unknown[];
  metadata: unknown[];
  memberships: unknown[];
  auth: {
    identities: unknown[];
    sessions: unknown[];
  };
  app_usage: {
    events: unknown[];
    rollups: unknown[];
  };
  repositories: unknown[];
  threads: unknown[];
  messages: unknown[];
  runs: unknown[];
  memories: unknown[];
  notifications: unknown[];
}

export interface DataSubjectDeletionRequest {
  reason?: string;
}

export interface DataSubjectDeletionResponse {
  request_id: string;
  status: "pending";
  requested_at: string;
  account_status: "pending_deletion";
  revoked: {
    auth_sessions: number;
  };
}

export interface PublicStoreDocument {
  id: string;
  slug: string;
  name: string;
  summary: string | null;
  icon_url: string | null;
  repository_count: number;
  inventory_url: string;
  search_url: string;
  feed_url: string;
  created_at: string;
  updated_at: string;
}

export interface PublicStoreRepositoryReference {
  id: string;
  owner: string | null;
  name: string;
  summary: string | null;
  repository_url: string;
  clone_url: string | null;
  browse_url: string | null;
  default_branch: string | null;
  default_branch_hash: string | null;
  package_icon: string | null;
  source: "local" | "remote";
  created_at: string;
  updated_at: string;
}

export interface PublicStoreFeedItem {
  id: string;
  type:
    | "inventory.add"
    | "inventory.remove"
    | "repo.push"
    | "repo.tag"
    | "repo.delete";
  published: string;
  repository: PublicStoreRepositoryReference;
  ref?: string;
  before_hash?: string | null;
  after_hash?: string | null;
  commit_count?: number;
  commits?: Array<{
    hash: string;
    message: string;
    author_name: string;
    author_email: string;
    committed: string;
  }>;
}

export interface PublicStoreResponse {
  store: PublicStoreDocument;
}

export interface PublicStoreInventoryResponse {
  store: PublicStoreDocument;
  total: number;
  limit: number;
  offset: number;
  items: PublicStoreRepositoryReference[];
}

export interface PublicStoreRepositoryResponse {
  repository: PublicStoreRepositoryReference;
}

export interface PublicStoreSearchResponse {
  store: PublicStoreDocument;
  total: number;
  query: string;
  limit: number;
  offset: number;
  repositories: PublicStoreRepositoryReference[];
}

export interface PublicStoreFeedResponse {
  store: PublicStoreDocument;
  total: number;
  limit: number;
  offset: number;
  items: PublicStoreFeedItem[];
}

type PaginationQuery = {
  limit?: string;
  offset?: string;
};

export interface SpaceModelOption {
  id: string;
  name: string;
  description?: string;
  source?: "models_api" | "gateway" | "fallback";
  disabled?: boolean;
}

export interface SpaceModelSettingsResponse {
  ai_model: string;
  model: string;
  model_backend: "openai" | "anthropic" | "google";
  available_models: {
    openai: SpaceModelOption[];
    anthropic: SpaceModelOption[];
    google: SpaceModelOption[];
  };
  catalog_status: "fresh" | "cached" | "fallback" | "unconfigured";
  token_limit: number;
}

export type SpaceModelUpdateRequest = (
  | { model: string; ai_model?: string }
  | { model?: string; ai_model: string }
) & {
  provider?: string;
  model_backend?: string;
};

export interface SpaceCreateRequest {
  name: string;
  id?: string;
  description?: string;
  installFeaturedApps?: boolean;
}

export interface SpaceUpdateRequest {
  name?: string;
  description?: string | null;
  ai_model?: string;
  ai_provider?: string;
  model_backend?: string;
  security_posture?: Space["security_posture"];
}

export interface ThreadShareRecord {
  id: string;
  thread_id: string;
  space_id: string;
  created_by: string | null;
  token: string;
  mode: "public" | "password";
  expires_at: string | null;
  revoked_at: string | null;
  last_accessed_at: string | null;
  created_at: string;
}

export interface ThreadShareWithLinks extends ThreadShareRecord {
  share_path: string;
  share_url: string;
}

export interface ThreadShareCreateRequest {
  mode?: string;
  password?: string;
  expires_at?: string;
  expires_in_days?: number;
}

type KnownApiRouteSchema = {
  "/setup/complete": {
    $post: JsonEndpoint<ApiRouteNoBody, { success: true }>;
  };
  "/spaces": {
    $post: JsonEndpoint<ApiRouteJson<SpaceCreateRequest>, { space: Space }, 201>;
  };
  "/spaces/:spaceId": {
    $patch: JsonEndpoint<
      ApiRouteParam<"spaceId"> & ApiRouteJson<SpaceUpdateRequest>,
      { space: Space }
    >;
    $delete: JsonEndpoint<ApiRouteParam<"spaceId">, { success: true }>;
  };
  "/spaces/:spaceId/model": {
    $get: JsonEndpoint<
      ApiRouteParam<"spaceId">,
      SpaceModelSettingsResponse
    >;
    $patch: JsonEndpoint<
      ApiRouteParam<"spaceId"> & ApiRouteJson<SpaceModelUpdateRequest>,
      SpaceModelSettingsResponse
    >;
  };
  "/threads/:id/share": {
    $post: JsonEndpoint<
      ApiRouteParam<"id"> & ApiRouteJson<ThreadShareCreateRequest>,
      {
        share: ThreadShareRecord;
        share_path: string;
        share_url: string;
        password_required: boolean;
      },
      201
    >;
  };
  "/threads/:id/shares": {
    $get: JsonEndpoint<
      ApiRouteParam<"id">,
      { shares: ThreadShareWithLinks[] }
    >;
  };
  "/threads/:id/shares/:shareId/revoke": {
    $post: JsonEndpoint<
      ApiRouteParam<"id" | "shareId">,
      { success: true }
    >;
  };
  "/me/privacy": {
    $get: JsonEndpoint<Record<string, never>, PrivacyAccessSummaryResponse>;
  };
  "/me/privacy/access": {
    $get: JsonEndpoint<Record<string, never>, PrivacyAccessSummaryResponse>;
  };
  "/me/privacy/export": {
    $get: JsonEndpoint<Record<string, never>, DataSubjectExportResponse>;
  };
  "/me/privacy/deletion-requests": {
    $post: JsonEndpoint<
      ApiRouteJson<DataSubjectDeletionRequest>,
      DataSubjectDeletionResponse,
      202
    >;
  };
  "/public/stores/:storeSlug": {
    $get: JsonEndpoint<ApiRouteParam<"storeSlug">, PublicStoreResponse>;
  };
  "/public/stores/:storeSlug/inventory": {
    $get: JsonEndpoint<
      ApiRouteParam<"storeSlug"> & ApiRouteQuery<PaginationQuery>,
      PublicStoreInventoryResponse
    >;
  };
  "/public/stores/:storeSlug/inventory/:referenceId": {
    $get: JsonEndpoint<
      ApiRouteParam<"storeSlug" | "referenceId">,
      PublicStoreRepositoryResponse
    >;
  };
  "/public/stores/:storeSlug/search/repositories": {
    $get: JsonEndpoint<
      & ApiRouteParam<"storeSlug">
      & ApiRouteQuery<
        PaginationQuery & {
          q: string;
        }
      >,
      PublicStoreSearchResponse
    >;
  };
  "/public/stores/:storeSlug/feed": {
    $get: JsonEndpoint<
      ApiRouteParam<"storeSlug"> & ApiRouteQuery<PaginationQuery>,
      PublicStoreFeedResponse
    >;
  };
};

type ApiRouteSchema = KnownApiRouteSchema & {
  [path: string]: {
    [method: `$${Lowercase<string>}`]: LooseEndpoint;
  };
};

// The route implementation lives in the app-local control handlers. Known families
// are typed above; the index signature keeps route families available to
// hono/client while ownership continues to narrow.
export type ApiRoutes = Hono<{ Variables: ApiVariables }, ApiRouteSchema, "/">;

// ExactApiRoutes exposes only routes with confirmed request/response contracts.
// It is a separate client view so ApiRoutes keeps its compatibility fallback.
export type ExactApiRoutes = Hono<
  { Variables: ApiVariables },
  KnownApiRouteSchema,
  "/"
>;
