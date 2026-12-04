import type { Hono } from "hono";
import type { Space } from "./shared/workspace-types.ts";
import type { SpaceStorageFile } from "./shared/storage-types.ts";
import type {
  AgentTask,
  AgentTaskPriority,
  AgentTaskStatus,
} from "./shared/agent-task-types.ts";
import type {
  Message,
  Thread,
  ThreadCreateRequest,
  ThreadMessageCreateRequest,
  ThreadUpdateRequest,
} from "./shared/thread-types.ts";
import type { ThreadShareRecord } from "./shared/thread-share-types.ts";
import type {
  ThreadHistoryQuery,
  ThreadHistoryResponse,
  ThreadTimelineQuery,
  ThreadTimelineResponse,
} from "./shared/thread-history-types.ts";

export type { ThreadShareRecord } from "./shared/thread-share-types.ts";

export type ApiVariables = Record<string, unknown>;

type JsonEndpoint<
  Input,
  Output,
  Status extends 200 | 201 | 202 | 401 | 403 | 404 | 410 | 429 = 200,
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

type StorageFileResponse = Omit<SpaceStorageFile, "r2_key">;

type StorageOperationError = { file_id: string; error: string };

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

export type PublicThreadShareResponse = {
  token: string;
  share: Pick<ThreadShareRecord, "mode" | "expires_at" | "created_at">;
  thread: Pick<Thread, "id" | "title" | "created_at" | "updated_at">;
  messages: Array<
    Omit<Pick<Message, "id" | "role" | "content" | "sequence" | "created_at">, "role"> & {
      role: Extract<Message["role"], "user" | "assistant">;
    }
  >;
};

export type PublicThreadShareError = {
  error: { code: string; message: string; details?: unknown };
};

export type PublicThreadSharePasswordChallenge = PublicThreadShareError & {
  requires_password: true;
};

type PublicThreadShareEndpoint<Input, ErrorStatus extends 403 | 404 | 429> =
  | JsonEndpoint<Input, PublicThreadShareResponse, 200>
  | JsonEndpoint<Input, PublicThreadSharePasswordChallenge, 401>
  | JsonEndpoint<Input, PublicThreadShareError, ErrorStatus>;

export interface AgentTaskCreateRequest {
  title: string;
  description?: string;
  status?: AgentTaskStatus;
  priority?: AgentTaskPriority;
  agent_type?: string;
  model?: string;
  plan?: Record<string, unknown> | string;
  due_at?: string;
  thread_id?: string;
  create_thread?: boolean;
}

export interface AgentTaskUpdateRequest {
  title?: string;
  description?: string | null;
  status?: AgentTaskStatus;
  priority?: AgentTaskPriority;
  agent_type?: string;
  model?: string | null;
  plan?: Record<string, unknown> | string | null;
  due_at?: string | null;
  thread_id?: string | null;
  last_run_id?: string | null;
  started_at?: string | null;
  completed_at?: string | null;
}

type KnownApiRouteSchema = {
  "/public/thread-shares/:token": {
    $get: PublicThreadShareEndpoint<ApiRouteParam<"token">, 404>;
  };
  "/public/thread-shares/:token/access": {
    $post: PublicThreadShareEndpoint<
      ApiRouteParam<"token"> & ApiRouteJson<{ password?: string }>,
      403 | 404 | 429
    >;
  };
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
  "/spaces/:spaceId/storage": {
    $get: JsonEndpoint<
      ApiRouteParam<"spaceId"> & ApiRouteQuery<{ path?: string }>,
      { files: StorageFileResponse[]; path: string; truncated: boolean }
    >;
  };
  "/spaces/:spaceId/storage/folders": {
    $post: JsonEndpoint<
      ApiRouteParam<"spaceId"> & ApiRouteJson<{ name: string; parent_path?: string }>,
      { folder: StorageFileResponse },
      201
    >;
  };
  "/spaces/:spaceId/storage/:fileId": {
    $get: JsonEndpoint<
      ApiRouteParam<"spaceId" | "fileId">,
      { file: StorageFileResponse }
    >;
    $patch: JsonEndpoint<
      ApiRouteParam<"spaceId" | "fileId"> &
        ApiRouteJson<{ name?: string; parent_path?: string }>,
      { file: StorageFileResponse }
    >;
    $delete: JsonEndpoint<
      ApiRouteParam<"spaceId" | "fileId">,
      { success: true; deleted_count: number }
    >;
  };
  "/spaces/:spaceId/storage/bulk-delete": {
    $post: JsonEndpoint<
      ApiRouteParam<"spaceId"> & ApiRouteJson<{ file_ids: string[] }>,
      { success: true; deleted_count: number; error_count: number; failed_ids: string[] }
    >;
  };
  "/spaces/:spaceId/storage/bulk-move": {
    $post: JsonEndpoint<
      ApiRouteParam<"spaceId"> & ApiRouteJson<{ file_ids: string[]; parent_path: string }>,
      { moved: StorageFileResponse[]; errors: StorageOperationError[]; success_count: number; error_count: number }
    >;
  };
  "/spaces/:spaceId/storage/bulk-rename": {
    $post: JsonEndpoint<
      ApiRouteParam<"spaceId"> & ApiRouteJson<{ renames: Array<{ file_id: string; name: string }> }>,
      { renamed: StorageFileResponse[]; errors: StorageOperationError[]; success_count: number; error_count: number }
    >;
  };
  "/spaces/:spaceId/storage/upload-url": {
    $post: JsonEndpoint<
      ApiRouteParam<"spaceId"> & ApiRouteJson<{
        name: string;
        parent_path?: string;
        size: number;
        mime_type?: string;
      }>,
      { file_id: string; upload_url: string; r2_key: string; expires_at: string },
      201
    >;
  };
  "/spaces/:spaceId/storage/confirm-upload": {
    $post: JsonEndpoint<
      ApiRouteParam<"spaceId"> & ApiRouteJson<{ file_id: string; sha256?: string }>,
      { file: StorageFileResponse }
    >;
  };
  "/spaces/:spaceId/storage/download-url": {
    $get: JsonEndpoint<
      ApiRouteParam<"spaceId"> & ApiRouteQuery<{ file_id?: string }>,
      { download_url: string; expires_at: string; file: StorageFileResponse }
    >;
  };
  "/spaces/:spaceId/agent-tasks": {
    $get: JsonEndpoint<
      ApiRouteParam<"spaceId"> & {
        query?: { status?: AgentTaskStatus; limit?: string; offset?: string };
      },
      { tasks: AgentTask[] }
    >;
    $post: JsonEndpoint<
      ApiRouteParam<"spaceId"> & ApiRouteJson<AgentTaskCreateRequest>,
      { task: AgentTask },
      201
    >;
  };
  "/agent-tasks/:id": {
    $get: JsonEndpoint<ApiRouteParam<"id">, { task: AgentTask }>;
    $patch: JsonEndpoint<
      ApiRouteParam<"id"> & ApiRouteJson<AgentTaskUpdateRequest>,
      { task: AgentTask }
    >;
    $delete: JsonEndpoint<ApiRouteParam<"id">, { success: true }>;
  };
  "/spaces/:spaceId/threads": {
    $get: JsonEndpoint<
      ApiRouteParam<"spaceId"> & { query?: { status?: string } },
      { threads: Thread[] }
    >;
    $post: JsonEndpoint<
      ApiRouteParam<"spaceId"> & ApiRouteJson<ThreadCreateRequest>,
      { thread: Thread },
      201
    >;
  };
  "/threads/:id": {
    $get: JsonEndpoint<ApiRouteParam<"id">, { thread: Thread }>;
    $patch: JsonEndpoint<
      ApiRouteParam<"id"> & ApiRouteJson<ThreadUpdateRequest>,
      { thread: Thread | null }
    >;
    $delete: JsonEndpoint<ApiRouteParam<"id">, { success: true }>;
  };
  "/threads/:id/archive": {
    $post: JsonEndpoint<ApiRouteParam<"id">, { success: true }>;
  };
  "/threads/:id/unarchive": {
    $post: JsonEndpoint<ApiRouteParam<"id">, { success: true }>;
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
  "/threads/:id/messages": {
    $get: JsonEndpoint<
      ApiRouteParam<"id"> & { query?: ThreadTimelineQuery },
      ThreadTimelineResponse
    >;
  };
  "/threads/:id/history": {
    $get: JsonEndpoint<
      ApiRouteParam<"id"> & { query?: ThreadHistoryQuery },
      ThreadHistoryResponse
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

type ExactApiRouteSchema = KnownApiRouteSchema & {
  "/threads/:id/messages": {
    $post: JsonEndpoint<
      ApiRouteParam<"id"> & ApiRouteJson<ThreadMessageCreateRequest>,
      { message: Message | null },
      201
    >;
  };
};

// ExactApiRoutes exposes only routes with confirmed request/response contracts.
// It is a separate client view so ApiRoutes keeps its compatibility fallback.
export type ExactApiRoutes = Hono<
  { Variables: ApiVariables },
  ExactApiRouteSchema,
  "/"
>;
