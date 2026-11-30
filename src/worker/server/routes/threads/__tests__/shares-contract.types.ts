import type {
  InferRequestType,
  InferResponseType,
  hc,
} from "hono/client";
import type { ExactApiRoutes } from "../../../../../contracts/public/rpc-types.ts";
import type { registerThreadShareRoutes } from "../shares.ts";

type Equal<Left, Right> =
  (<Value>() => Value extends Left ? 1 : 2) extends
    (<Value>() => Value extends Right ? 1 : 2) ? true : false;
type Assert<Value extends true> = Value;

// Hono represents a path with two parameters as an intersection. Flatten
// presentation recursively while preserving every key and optional modifier.
type Normalize<Request> = Request extends object
  ? { [Key in keyof Request]: Normalize<Request[Key]> }
  : Request;

type ThreadShareRoutes = ReturnType<typeof registerThreadShareRoutes>;
type Server = ReturnType<typeof hc<ThreadShareRoutes>>;
type Public = ReturnType<typeof hc<ExactApiRoutes>>;

type ServerCreate = Server["threads"][":id"]["share"]["$post"];
type PublicCreate = Public["threads"][":id"]["share"]["$post"];
type ServerList = Server["threads"][":id"]["shares"]["$get"];
type PublicList = Public["threads"][":id"]["shares"]["$get"];
type ServerRevoke = Server["threads"][":id"]["shares"][":shareId"]["revoke"]["$post"];
type PublicRevoke = Public["threads"][":id"]["shares"][":shareId"]["revoke"]["$post"];

// Full request comparison checks requiredness and disallows extra query, JSON,
// and header fields. Keep this proof server-side so the SPA imports only DTOs.
type _CreateRequest = Assert<Equal<
  Normalize<InferRequestType<ServerCreate>>,
  Normalize<InferRequestType<PublicCreate>>
>>;
type _CreateResult = Assert<Equal<
  InferResponseType<ServerCreate, 201>,
  InferResponseType<PublicCreate, 201>
>>;
type _ListRequest = Assert<Equal<
  Normalize<InferRequestType<ServerList>>,
  Normalize<InferRequestType<PublicList>>
>>;
type _ListResult = Assert<Equal<
  InferResponseType<ServerList, 200>,
  InferResponseType<PublicList, 200>
>>;
type _RevokeRequest = Assert<Equal<
  Normalize<InferRequestType<ServerRevoke>>,
  Normalize<InferRequestType<PublicRevoke>>
>>;
type _RevokeResult = Assert<Equal<
  InferResponseType<ServerRevoke, 200>,
  InferResponseType<PublicRevoke, 200>
>>;
type _CreateStatus = Assert<Equal<
  Awaited<ReturnType<ServerCreate>>["status"],
  Awaited<ReturnType<PublicCreate>>["status"]
>>;
type _ListStatus = Assert<Equal<
  Awaited<ReturnType<ServerList>>["status"],
  Awaited<ReturnType<PublicList>>["status"]
>>;
type _RevokeStatus = Assert<Equal<
  Awaited<ReturnType<ServerRevoke>>["status"],
  Awaited<ReturnType<PublicRevoke>>["status"]
>>;
