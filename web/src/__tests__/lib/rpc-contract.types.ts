import type { InferRequestType, InferResponseType } from "hono/client";
import type {
  PublicThreadShareError,
  PublicThreadSharePasswordChallenge,
  PublicThreadShareResponse,
} from "takos-api-contract/rpc-types";
import type {
  AgentTaskBase,
  AgentTaskResumeTarget,
  AgentTaskRunSummary,
  Space,
  SpaceStorageFile,
  Thread,
  ThreadCreateRequest,
  ThreadHistoryQuery,
  ThreadHistoryResponse,
  ThreadUpdateRequest,
} from "takos-api-contract/shared/types";
import { exactRpc, rpcJson } from "../../lib/rpc.ts";

type Equal<Left, Right> =
  (<Value>() => Value extends Left ? 1 : 2) extends
    (<Value>() => Value extends Right ? 1 : 2) ? true : false;
type SameShape<Left, Right> = [Left] extends [Right]
  ? [Right] extends [Left] ? true : false
  : false;
type Assert<Value extends true> = Value;
type SetupCompleteResponse = InferResponseType<
  typeof exactRpc.setup.complete.$post
>;
type SetupCompleteResponseIsExact = Assert<
  Equal<SetupCompleteResponse, { success: true }>
>;
type SpaceModelResponse = InferResponseType<
  typeof exactRpc.spaces[":spaceId"]["model"]["$get"]
>;
type SpaceModelGetPatchAgree = Assert<
  Equal<
    SpaceModelResponse,
    InferResponseType<
      typeof exactRpc.spaces[":spaceId"]["model"]["$patch"]
    >
  >
>;
type SpaceModelFieldIsExact = Assert<
  Equal<SpaceModelResponse["model_backend"], "openai" | "anthropic" | "google">
>;
type SpaceCreateResponse = InferResponseType<typeof exactRpc.spaces.$post>;
type SpaceCreateResponseIsExact = Assert<
  Equal<SpaceCreateResponse, { space: Space }>
>;
type SpaceUpdateResponse = InferResponseType<
  typeof exactRpc.spaces[":spaceId"]["$patch"]
>;
type SpaceUpdateResponseIsExact = Assert<
  Equal<SpaceUpdateResponse, { space: Space }>
>;
type SpaceDeleteResponse = InferResponseType<
  typeof exactRpc.spaces[":spaceId"]["$delete"]
>;
type SpaceDeleteResponseIsExact = Assert<
  Equal<SpaceDeleteResponse, { success: true }>
>;
type ThreadShareListResponse = InferResponseType<
  typeof exactRpc.threads[":id"]["shares"]["$get"]
>;
type SpaceThreadList = typeof exactRpc.spaces[":spaceId"]["threads"]["$get"];
type ThreadGet = typeof exactRpc.threads[":id"]["$get"];
type SpaceThreadListInputIsExact = Assert<
  SameShape<
    InferRequestType<SpaceThreadList>,
    { param: { spaceId: string }; query?: { status?: string } }
  >
>;
type SpaceThreadListOutputIsExact = Assert<
  Equal<InferResponseType<SpaceThreadList>, { threads: Thread[] }>
>;
type ThreadGetInputIsExact = Assert<
  SameShape<InferRequestType<ThreadGet>, { param: { id: string } }>
>;
type ThreadGetOutputIsExact = Assert<
  Equal<InferResponseType<ThreadGet>, { thread: Thread }>
>;
type ThreadCreate = typeof exactRpc.spaces[":spaceId"]["threads"]["$post"];
type ThreadUpdate = typeof exactRpc.threads[":id"]["$patch"];
type ThreadDelete = typeof exactRpc.threads[":id"]["$delete"];
type ThreadArchive = typeof exactRpc.threads[":id"]["archive"]["$post"];
type ThreadUnarchive = typeof exactRpc.threads[":id"]["unarchive"]["$post"];
type _ThreadMutationContracts = [
  Assert<SameShape<
    InferRequestType<ThreadCreate>,
    { param: { spaceId: string }; json: ThreadCreateRequest }
  >>,
  Assert<Equal<InferResponseType<ThreadCreate, 201>, { thread: Thread }>>,
  Assert<SameShape<
    InferRequestType<ThreadUpdate>,
    { param: { id: string }; json: ThreadUpdateRequest }
  >>,
  Assert<Equal<InferResponseType<ThreadUpdate>, { thread: Thread | null }>>,
  Assert<Equal<InferResponseType<ThreadDelete>, { success: true }>>,
  Assert<Equal<InferResponseType<ThreadArchive>, { success: true }>>,
  Assert<Equal<InferResponseType<ThreadUnarchive>, { success: true }>>,
];
type ThreadHistoryGet = typeof exactRpc.threads[":id"]["history"]["$get"];
type ThreadHistoryRequest = InferRequestType<ThreadHistoryGet>;
type ThreadHistoryRequestQueryIsExact = Assert<
  Equal<NonNullable<ThreadHistoryRequest["query"]>, ThreadHistoryQuery>
>;
type ThreadHistoryResponseIsExact = Assert<
  Equal<InferResponseType<ThreadHistoryGet>, ThreadHistoryResponse>
>;
type ThreadHistoryStatusIsExact = Assert<
  Equal<Awaited<ReturnType<ThreadHistoryGet>>["status"], 200>
>;
type ThreadShareListResponseIsExact = Assert<
  Equal<ThreadShareListResponse["shares"][number]["mode"], "public" | "password">
>;
type ThreadShareCreateResponse = InferResponseType<
  typeof exactRpc.threads[":id"]["share"]["$post"]
>;
type ThreadShareCreateResponseIsExact = Assert<
  Equal<ThreadShareCreateResponse["password_required"], boolean>
>;
type ThreadShareRevokeResponse = InferResponseType<
  typeof exactRpc.threads[":id"]["shares"][":shareId"]["revoke"]["$post"]
>;
type ThreadShareRevokeResponseIsExact = Assert<
  Equal<ThreadShareRevokeResponse, { success: true }>
>;
type PublicShareGet = typeof exactRpc.public["thread-shares"][":token"]["$get"];
type PublicShareAccess = typeof exactRpc.public["thread-shares"][":token"]["access"]["$post"];
type PublicShareGetInputIsExact = Assert<
  SameShape<InferRequestType<PublicShareGet>, { param: { token: string } }>
>;
type PublicShareAccessInputIsExact = Assert<
  SameShape<
    InferRequestType<PublicShareAccess>,
    { param: { token: string }; json: { password?: string } }
  >
>;
type PublicShareGetStatusIsExact = Assert<
  Equal<Awaited<ReturnType<PublicShareGet>>["status"], 200 | 401 | 404>
>;
type PublicShareAccessStatusIsExact = Assert<
  Equal<Awaited<ReturnType<PublicShareAccess>>["status"], 200 | 401 | 403 | 404 | 429>
>;
type PublicShareGetSuccessIsExact = Assert<
  Equal<InferResponseType<PublicShareGet, 200>, PublicThreadShareResponse>
>;
type PublicShareAccessSuccessIsExact = Assert<
  Equal<InferResponseType<PublicShareAccess, 200>, PublicThreadShareResponse>
>;
type PublicShareGetChallengeIsExact = Assert<
  Equal<InferResponseType<PublicShareGet, 401>, PublicThreadSharePasswordChallenge>
>;
type PublicShareAccessChallengeIsExact = Assert<
  Equal<InferResponseType<PublicShareAccess, 401>, PublicThreadSharePasswordChallenge>
>;
type PublicShareAccessErrorIsExact = Assert<
  Equal<InferResponseType<PublicShareAccess, 403>, PublicThreadShareError>
>;
type StorageListResponse = InferResponseType<
  typeof exactRpc.spaces[":spaceId"]["storage"]["$get"]
>;
type StorageListFileIsExact = Assert<
  Equal<StorageListResponse["files"][number], Omit<SpaceStorageFile, "r2_key">>
>;
type StorageListTruncatedIsExact = Assert<
  Equal<StorageListResponse["truncated"], boolean>
>;
type StorageBulkDeleteResponse = InferResponseType<
  typeof exactRpc.spaces[":spaceId"]["storage"]["bulk-delete"]["$post"]
>;
type StorageBulkDeleteErrorsAreExact = Assert<
  Equal<StorageBulkDeleteResponse["failed_ids"], string[]>
>;
type StorageUploadUrl = typeof exactRpc.spaces[":spaceId"]["storage"]["upload-url"]["$post"];
type StorageConfirmUpload = typeof exactRpc.spaces[":spaceId"]["storage"]["confirm-upload"]["$post"];
type StorageDownloadUrl = typeof exactRpc.spaces[":spaceId"]["storage"]["download-url"]["$get"];
type StorageUploadStatusIsExact = Assert<
  Equal<Awaited<ReturnType<StorageUploadUrl>>["status"], 201>
>;
type StorageConfirmStatusIsExact = Assert<
  Equal<Awaited<ReturnType<StorageConfirmUpload>>["status"], 200>
>;
type StorageDownloadStatusIsExact = Assert<
  Equal<Awaited<ReturnType<StorageDownloadUrl>>["status"], 200>
>;
type StorageUploadResponseIsExact = Assert<
  Equal<InferResponseType<StorageUploadUrl, 201>, {
    file_id: string;
    upload_url: string;
    r2_key: string;
    expires_at: string;
  }>
>;
type StorageConfirmResponseIsExact = Assert<
  Equal<InferResponseType<StorageConfirmUpload, 200>, {
    file: Omit<SpaceStorageFile, "r2_key">;
  }>
>;
type StorageDownloadResponseIsExact = Assert<
  Equal<InferResponseType<StorageDownloadUrl, 200>, {
    download_url: string;
    expires_at: string;
    file: Omit<SpaceStorageFile, "r2_key">;
  }>
>;

function checkSetupContract(client: typeof exactRpc): void {
  // Known no-body endpoints accept an omitted argument.
  void client.setup.complete.$post();

  // The exact view must not let the compatibility fallback hide an untyped route.
  // @ts-expect-error No confirmed `setup/unknown` route exists.
  void client.setup.unknown.$post();

  // The setup completion contract has no request body.
  // @ts-expect-error The confirmed route accepts no JSON body.
  void client.setup.complete.$post({ json: { complete: true } });
}

function checkSpaceModelContract(client: typeof exactRpc): void {
  void client.spaces[":spaceId"].model.$get({
    param: { spaceId: "space-id" },
  });
  void client.spaces[":spaceId"].model.$patch({
    param: { spaceId: "space-id" },
    json: { model: "gpt-5.5" },
  });

  // @ts-expect-error Space-scoped model requests need their path parameter.
  void client.spaces[":spaceId"].model.$get();
  void client.spaces[":spaceId"].model.$patch({
    param: { spaceId: "space-id" },
    // @ts-expect-error The model update requires a model name.
    json: {},
  });
  // @ts-expect-error No confirmed model delete route exists.
  void client.spaces[":spaceId"].model.$delete({
    param: { spaceId: "space-id" },
  });
}

async function checkSpaceModelInference(client: typeof exactRpc): Promise<void> {
  const response = await client.spaces[":spaceId"].model.$get({
    param: { spaceId: "space-id" },
  });
  const model = await rpcJson(response);
  const backend: "openai" | "anthropic" | "google" = model.model_backend;
  const tokenLimit: number = model.token_limit;
  const optionName: string = model.available_models.openai[0].name;
  void backend;
  void tokenLimit;
  void optionName;
  // @ts-expect-error The response has no storage setting.
  void model.storage;
}

function checkSpaceCrudContract(client: typeof exactRpc): void {
  void client.spaces.$post({ json: { name: "Workspace" } });
  void client.spaces[":spaceId"].$patch({
    param: { spaceId: "workspace-id" },
    json: { description: null },
  });
  void client.spaces[":spaceId"].$delete({
    param: { spaceId: "workspace-id" },
  });

  // @ts-expect-error Create requires its JSON name body.
  void client.spaces.$post();
  void client.spaces.$post({
    // @ts-expect-error installFeaturedApps must be a boolean.
    json: { name: "Workspace", installFeaturedApps: "yes" },
  });
  // @ts-expect-error Update requires the spaceId path parameter.
  void client.spaces[":spaceId"].$patch({ json: { name: "Workspace" } });
  void client.spaces[":spaceId"].$patch({
    param: { spaceId: "workspace-id" },
    // @ts-expect-error PATCH accepts only the route's declared fields.
    json: { unknown: true },
  });
  // @ts-expect-error Delete requires the spaceId path parameter.
  void client.spaces[":spaceId"].$delete();
}

async function checkSpaceCrudInference(client: typeof exactRpc): Promise<void> {
  const response = await client.spaces.$post({
    json: { name: "Workspace" },
  });
  const data = await rpcJson(response);
  const slug: string = data.space.slug;
  void slug;
  // @ts-expect-error Create returns one space, not a list.
  void data.spaces;
}

function checkThreadShareContract(client: typeof exactRpc): void {
  void client.threads[":id"].shares.$get({ param: { id: "thread-id" } });
  void client.threads[":id"].share.$post({
    param: { id: "thread-id" },
    json: { mode: "password", expires_in_days: 7 },
  });
  void client.threads[":id"].shares[":shareId"].revoke.$post({
    param: { id: "thread-id", shareId: "share-id" },
  });

  // @ts-expect-error List requires a thread id.
  void client.threads[":id"].shares.$get();
  // @ts-expect-error Create requires its JSON body.
  void client.threads[":id"].share.$post({ param: { id: "thread-id" } });
  void client.threads[":id"].share.$post({
    param: { id: "thread-id" },
    // @ts-expect-error The route accepts a numeric expiration in days.
    json: { expires_in_days: "7" },
  });
  void client.threads[":id"].shares[":shareId"].revoke.$post({
    // @ts-expect-error Revoke requires both path parameters.
    param: { id: "thread-id" },
  });
}

function checkThreadHistoryContract(client: typeof exactRpc): void {
  void client.threads[":id"].history.$get({ param: { id: "thread-id" } });
  void client.threads[":id"].history.$get({
    param: { id: "thread-id" },
    query: { limit: "100", offset: "0", include_messages: "0", root_run_id: "run-id" },
  });
  // @ts-expect-error A thread id is required.
  void client.threads[":id"].history.$get({ query: { limit: "100" } });
  void client.threads[":id"].history.$get({
    param: { id: "thread-id" },
    // @ts-expect-error The validator accepts string pagination values.
    query: { limit: 100 },
  });
  void client.threads[":id"].history.$get({
    param: { id: "thread-id" },
    // @ts-expect-error Undeclared query keys are not part of the contract.
    query: { unexpected: "value" },
  });
  void client.threads[":id"].history.$get({
    param: { id: "thread-id" },
    // @ts-expect-error GET has no JSON request body.
    json: { include_messages: "0" },
  });
}

function checkPublicShareContract(client: typeof exactRpc): void {
  void client.public["thread-shares"][":token"].$get({
    param: { token: "share-token" },
  });
  void client.public["thread-shares"][":token"].access.$post({
    param: { token: "share-token" },
    json: { password: "secret" },
  });
  void client.public["thread-shares"][":token"].access.$post({
    param: { token: "share-token" },
    json: {},
  });
  // @ts-expect-error The public share read requires a token.
  void client.public["thread-shares"][":token"].$get();
  void client.public["thread-shares"][":token"].$get({
    param: { token: "share-token" },
    // @ts-expect-error GET does not accept a JSON body.
    json: { password: "secret" },
  });
  void client.public["thread-shares"][":token"].access.$post({
    param: { token: "share-token" },
    // @ts-expect-error The password, when supplied, is a string.
    json: { password: 123 },
  });
  // @ts-expect-error The public share has no mutation route.
  void client.public["thread-shares"][":token"].$delete({
    param: { token: "share-token" },
  });
}

async function checkThreadHistoryInference(client: typeof exactRpc): Promise<void> {
  const response = await client.threads[":id"].history.$get({
    param: { id: "thread-id" },
  });
  const data = await rpcJson(response);
  const count: number = data.total;
  const focusRunId: string | null = data.focus.latest_run_id;
  const messageContent: string = data.messages[0].content;
  void count;
  void focusRunId;
  void messageContent;
  // @ts-expect-error The history response has no shares collection.
  void data.shares;
}

async function checkThreadShareInference(client: typeof exactRpc): Promise<void> {
  const response = await client.threads[":id"].shares.$get({
    param: { id: "thread-id" },
  });
  const data = await rpcJson(response);
  const shareUrl: string = data.shares[0].share_url;
  void shareUrl;
  // @ts-expect-error A listed share has no password hash.
  void data.shares[0].password_hash;

  const created = await rpcJson(await client.threads[":id"].share.$post({
    param: { id: "thread-id" },
    json: { mode: "public" },
  }));
  const passwordRequired: boolean = created.password_required;
  void passwordRequired;
  // @ts-expect-error The create response share has no list-only links.
  void created.share.share_url;
}

function checkStorageManagementContract(client: typeof exactRpc): void {
  const storage = client.spaces[":spaceId"].storage;
  void storage.$get({ param: { spaceId: "space-id" }, query: { path: "/" } });
  void storage.folders.$post({
    param: { spaceId: "space-id" },
    json: { name: "folder", parent_path: "/" },
  });
  void storage[":fileId"].$patch({
    param: { spaceId: "space-id", fileId: "file-id" },
    json: { name: "renamed" },
  });
  void storage[":fileId"].$delete({
    param: { spaceId: "space-id", fileId: "file-id" },
  });
  void storage["bulk-delete"].$post({
    param: { spaceId: "space-id" },
    json: { file_ids: ["file-id"] },
  });
  void storage["bulk-move"].$post({
    param: { spaceId: "space-id" },
    json: { file_ids: ["file-id"], parent_path: "/folder" },
  });
  void storage["bulk-rename"].$post({
    param: { spaceId: "space-id" },
    json: { renames: [{ file_id: "file-id", name: "renamed" }] },
  });

  // @ts-expect-error List requires the space path parameter.
  void storage.$get({ query: { path: "/" } });
  void storage.folders.$post({
    param: { spaceId: "space-id" },
    // @ts-expect-error Folder creation requires a name.
    json: { parent_path: "/" },
  });
  void storage["bulk-move"].$post({
    param: { spaceId: "space-id" },
    // @ts-expect-error Moving files requires the destination path.
    json: { file_ids: ["file-id"] },
  });
  // @ts-expect-error No confirmed bulk-copy route exists.
  void storage["bulk-copy"].$post({
    param: { spaceId: "space-id" },
    json: { file_ids: ["file-id"] },
  });
}

async function checkStorageManagementInference(client: typeof exactRpc): Promise<void> {
  const response = await client.spaces[":spaceId"].storage.$get({
    param: { spaceId: "space-id" },
    query: { path: "/" },
  });
  const data = await rpcJson(response);
  const name: string = data.files[0].name;
  const truncated: boolean = data.truncated;
  void name;
  void truncated;
  // @ts-expect-error Storage list records never expose the internal R2 key.
  void data.files[0].r2_key;
}

function checkStorageTransferContract(client: typeof exactRpc): void {
  const storage = client.spaces[":spaceId"].storage;
  void storage["upload-url"].$post({
    param: { spaceId: "space-id" },
    json: { name: "file.txt", size: 4, parent_path: "/", mime_type: "text/plain" },
  });
  void storage["confirm-upload"].$post({
    param: { spaceId: "space-id" },
    json: { file_id: "file-id" },
  });
  void storage["download-url"].$get({
    param: { spaceId: "space-id" },
    query: { file_id: "file-id" },
  });

  // @ts-expect-error Upload URL creation requires a file size.
  void storage["upload-url"].$post({ param: { spaceId: "space-id" }, json: { name: "file.txt" } });
  // @ts-expect-error Upload confirmation requires a file ID.
  void storage["confirm-upload"].$post({ param: { spaceId: "space-id" }, json: {} });
  // @ts-expect-error Download URL requires a space path parameter.
  void storage["download-url"].$get({ query: { file_id: "file-id" } });
  // @ts-expect-error Binary ZIP download is not part of this JSON transfer contract.
  void storage["download-zip"].$get({ param: { spaceId: "space-id" }, query: { path: "/" } });
}

async function checkStorageTransferInference(client: typeof exactRpc): Promise<void> {
  const storage = client.spaces[":spaceId"].storage;
  const upload = await rpcJson(await storage["upload-url"].$post({
    param: { spaceId: "space-id" },
    json: { name: "file.txt", size: 4 },
  }));
  const uploadUrl: string = upload.upload_url;
  const uploadKey: string = upload.r2_key;
  void uploadUrl;
  void uploadKey;
  const confirmed = await rpcJson(await storage["confirm-upload"].$post({
    param: { spaceId: "space-id" },
    json: { file_id: upload.file_id },
  }));
  const fileName: string = confirmed.file.name;
  void fileName;
  // @ts-expect-error Confirmed public files have no internal R2 key.
  void confirmed.file.r2_key;
  const downloaded = await rpcJson(await storage["download-url"].$get({
    param: { spaceId: "space-id" },
    query: { file_id: upload.file_id },
  }));
  const expiresAt: string = downloaded.expires_at;
  void expiresAt;
  // @ts-expect-error Download URL metadata has no upload URL.
  void downloaded.upload_url;
}

type AgentTaskListResponse = InferResponseType<
  typeof exactRpc.spaces[":spaceId"]["agent-tasks"]["$get"]
>;
type ExpectedAgentTask = AgentTaskBase & {
  thread_title: string | null;
  latest_run: AgentTaskRunSummary | null;
  resume_target: AgentTaskResumeTarget | null;
};
type AgentTaskListIsExact = Assert<
  Equal<keyof AgentTaskListResponse, "tasks"> &
    SameShape<AgentTaskListResponse["tasks"][number], ExpectedAgentTask>
>;
type AgentTaskCreateResponse = InferResponseType<
  typeof exactRpc.spaces[":spaceId"]["agent-tasks"]["$post"]
>;
type AgentTaskCreateIsExact = Assert<
  Equal<keyof AgentTaskCreateResponse, "task"> &
    SameShape<AgentTaskCreateResponse["task"], ExpectedAgentTask>
>;
type AgentTaskPatchResponse = InferResponseType<
  typeof exactRpc["agent-tasks"][":id"]["$patch"]
>;
type AgentTaskPatchAgreesWithCreate = Assert<
  SameShape<AgentTaskPatchResponse, AgentTaskCreateResponse>
>;
type AgentTaskDeleteResponse = InferResponseType<
  typeof exactRpc["agent-tasks"][":id"]["$delete"]
>;
type AgentTaskDeleteIsExact = Assert<
  Equal<AgentTaskDeleteResponse, { success: true }>
>;

function checkAgentTaskCrudContract(client: typeof exactRpc): void {
  void client.spaces[":spaceId"]["agent-tasks"].$get({
    param: { spaceId: "space-id" },
  });
  void client.spaces[":spaceId"]["agent-tasks"].$get({
    param: { spaceId: "space-id" },
    query: { status: "planned", limit: "20", offset: "0" },
  });
  void client.spaces[":spaceId"]["agent-tasks"].$post({
    param: { spaceId: "space-id" },
    json: { title: "Task", priority: "high" },
  });
  void client["agent-tasks"][":id"].$patch({
    param: { id: "task-id" },
    json: { status: "in_progress", thread_id: "thread-id" },
  });
  void client["agent-tasks"][":id"].$delete({ param: { id: "task-id" } });

  // @ts-expect-error Listing requires a space id.
  void client.spaces[":spaceId"]["agent-tasks"].$get();
  void client.spaces[":spaceId"]["agent-tasks"].$get({
    param: { spaceId: "space-id" },
    // @ts-expect-error The list status is restricted to server task statuses.
    query: { status: "unknown" },
  });
  void client.spaces[":spaceId"]["agent-tasks"].$post({
    param: { spaceId: "space-id" },
    // @ts-expect-error Creation requires a title.
    json: { priority: "high" },
  });
  void client["agent-tasks"][":id"].$patch({
    param: { id: "task-id" },
    // @ts-expect-error Status must match the server's task status enum.
    json: { status: "unknown" },
  });
  // @ts-expect-error PATCH requires a JSON body.
  void client["agent-tasks"][":id"].$patch({ param: { id: "task-id" } });
  // @ts-expect-error Deletion requires its task id.
  void client["agent-tasks"][":id"].$delete();
  void client["agent-tasks"][":id"].$delete({
    param: { id: "task-id" },
    // @ts-expect-error DELETE has no JSON body.
    json: { status: "deleted" },
  });
  // @ts-expect-error The AI-generated plan route has no exact contract yet.
  void client["agent-tasks"][":id"].plan.$post({ param: { id: "task-id" } });
}

async function checkAgentTaskCrudInference(client: typeof exactRpc): Promise<void> {
  const res = await client.spaces[":spaceId"]["agent-tasks"].$get({
    param: { spaceId: "space-id" },
  });
  const data = await rpcJson(res);
  const priority: "low" | "medium" | "high" | "urgent" = data.tasks[0].priority;
  const resumeReason: "active" | "failed" | "latest" | "thread" | undefined =
    data.tasks[0].resume_target?.reason;
  void priority;
  void resumeReason;
  // @ts-expect-error Task records do not contain a password hash.
  void data.tasks[0].password_hash;
}

// Referencing the function keeps this type-only check in the compiled program
// without issuing the endpoint at module load time.
void checkSetupContract;
void checkSpaceModelContract;
void checkSpaceModelInference;
void checkSpaceCrudContract;
void checkSpaceCrudInference;
void checkThreadShareContract;
void checkPublicShareContract;
void checkThreadHistoryContract;
void checkThreadHistoryInference;
void checkThreadShareInference;
void checkStorageManagementContract;
void checkStorageManagementInference;
void checkStorageTransferContract;
void checkStorageTransferInference;
void checkAgentTaskCrudContract;
void checkAgentTaskCrudInference;
type _SetupCompleteResponseIsExact = SetupCompleteResponseIsExact;
type _SpaceModelGetPatchAgree = SpaceModelGetPatchAgree;
type _SpaceModelFieldIsExact = SpaceModelFieldIsExact;
type _SpaceCreateResponseIsExact = SpaceCreateResponseIsExact;
type _SpaceUpdateResponseIsExact = SpaceUpdateResponseIsExact;
type _SpaceDeleteResponseIsExact = SpaceDeleteResponseIsExact;
type _SpaceThreadListInputIsExact = SpaceThreadListInputIsExact;
type _SpaceThreadListOutputIsExact = SpaceThreadListOutputIsExact;
type _ThreadGetInputIsExact = ThreadGetInputIsExact;
type _ThreadGetOutputIsExact = ThreadGetOutputIsExact;
type _ThreadShareListResponseIsExact = ThreadShareListResponseIsExact;
type _ThreadHistoryRequestQueryIsExact = ThreadHistoryRequestQueryIsExact;
type _ThreadHistoryResponseIsExact = ThreadHistoryResponseIsExact;
type _ThreadHistoryStatusIsExact = ThreadHistoryStatusIsExact;
type _ThreadShareCreateResponseIsExact = ThreadShareCreateResponseIsExact;
type _ThreadShareRevokeResponseIsExact = ThreadShareRevokeResponseIsExact;
type _PublicShareGetInputIsExact = PublicShareGetInputIsExact;
type _PublicShareAccessInputIsExact = PublicShareAccessInputIsExact;
type _PublicShareGetStatusIsExact = PublicShareGetStatusIsExact;
type _PublicShareAccessStatusIsExact = PublicShareAccessStatusIsExact;
type _PublicShareGetSuccessIsExact = PublicShareGetSuccessIsExact;
type _PublicShareAccessSuccessIsExact = PublicShareAccessSuccessIsExact;
type _PublicShareGetChallengeIsExact = PublicShareGetChallengeIsExact;
type _PublicShareAccessChallengeIsExact = PublicShareAccessChallengeIsExact;
type _PublicShareAccessErrorIsExact = PublicShareAccessErrorIsExact;
type _StorageListFileIsExact = StorageListFileIsExact;
type _StorageListTruncatedIsExact = StorageListTruncatedIsExact;
type _StorageBulkDeleteErrorsAreExact = StorageBulkDeleteErrorsAreExact;
type _StorageUploadStatusIsExact = StorageUploadStatusIsExact;
type _StorageConfirmStatusIsExact = StorageConfirmStatusIsExact;
type _StorageDownloadStatusIsExact = StorageDownloadStatusIsExact;
type _StorageUploadResponseIsExact = StorageUploadResponseIsExact;
type _StorageConfirmResponseIsExact = StorageConfirmResponseIsExact;
type _StorageDownloadResponseIsExact = StorageDownloadResponseIsExact;
type _AgentTaskListIsExact = AgentTaskListIsExact;
type _AgentTaskCreateIsExact = AgentTaskCreateIsExact;
type _AgentTaskPatchAgreesWithCreate = AgentTaskPatchAgreesWithCreate;
type _AgentTaskDeleteIsExact = AgentTaskDeleteIsExact;
