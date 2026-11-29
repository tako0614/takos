import type { InferResponseType } from "hono/client";
import type { Space } from "takos-api-contract/shared/types";
import { exactRpc, rpcJson } from "../../lib/rpc.ts";

type Equal<Left, Right> =
  (<Value>() => Value extends Left ? 1 : 2) extends
    (<Value>() => Value extends Right ? 1 : 2) ? true : false;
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

// Referencing the function keeps this type-only check in the compiled program
// without issuing the endpoint at module load time.
void checkSetupContract;
void checkSpaceModelContract;
void checkSpaceModelInference;
void checkSpaceCrudContract;
void checkSpaceCrudInference;
void checkThreadShareContract;
void checkThreadShareInference;
type _SetupCompleteResponseIsExact = SetupCompleteResponseIsExact;
type _SpaceModelGetPatchAgree = SpaceModelGetPatchAgree;
type _SpaceModelFieldIsExact = SpaceModelFieldIsExact;
type _SpaceCreateResponseIsExact = SpaceCreateResponseIsExact;
type _SpaceUpdateResponseIsExact = SpaceUpdateResponseIsExact;
type _SpaceDeleteResponseIsExact = SpaceDeleteResponseIsExact;
type _ThreadShareListResponseIsExact = ThreadShareListResponseIsExact;
type _ThreadShareCreateResponseIsExact = ThreadShareCreateResponseIsExact;
type _ThreadShareRevokeResponseIsExact = ThreadShareRevokeResponseIsExact;
