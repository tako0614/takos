import type { InferResponseType } from "hono/client";
import { exactRpc } from "../../lib/rpc.ts";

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

// Referencing the function keeps this type-only check in the compiled program
// without issuing the endpoint at module load time.
void checkSetupContract;
type _SetupCompleteResponseIsExact = SetupCompleteResponseIsExact;
