import type { InferResponseType } from "hono/client";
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

// Referencing the function keeps this type-only check in the compiled program
// without issuing the endpoint at module load time.
void checkSetupContract;
void checkSpaceModelContract;
void checkSpaceModelInference;
type _SetupCompleteResponseIsExact = SetupCompleteResponseIsExact;
type _SpaceModelGetPatchAgree = SpaceModelGetPatchAgree;
type _SpaceModelFieldIsExact = SpaceModelFieldIsExact;
