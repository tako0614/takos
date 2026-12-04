import type { hc, InferRequestType, InferResponseType } from "hono/client";
import type { ExactApiRoutes } from "../../../../../contracts/public/rpc-types.ts";
import type { registerThreadMessageRoutes } from "../messages.ts";

type Equal<Left, Right> =
  (<Value>() => Value extends Left ? 1 : 2) extends
    (<Value>() => Value extends Right ? 1 : 2) ? true : false;
type Assert<Value extends true> = Value;
type Normalize<Value> = Value extends object
  ? { [Key in keyof Value]: Normalize<Value[Key]> }
  : Value;

type Server = ReturnType<typeof hc<ReturnType<typeof registerThreadMessageRoutes>>>;
type Public = ReturnType<typeof hc<ExactApiRoutes>>;
type ServerGet = Server["threads"][":id"]["messages"]["$get"];
type PublicGet = Public["threads"][":id"]["messages"]["$get"];

// Hono supplies an empty query object when the URL has no query string.
type ServerRequest = InferRequestType<ServerGet>;
type PublicRequest = InferRequestType<PublicGet>;
type _Request = Assert<Equal<
  Normalize<Omit<ServerRequest, "query"> & { query?: ServerRequest["query"] }>,
  Normalize<PublicRequest>
>>;
type _Response = Assert<Equal<
  InferResponseType<ServerGet, 200>,
  InferResponseType<PublicGet, 200>
>>;
type _Status = Assert<Equal<Awaited<ReturnType<PublicGet>>["status"], 200>>;

type ServerPost = Server["threads"][":id"]["messages"]["$post"];
type PublicPost = Public["threads"][":id"]["messages"]["$post"];

type _PostRequest = Assert<Equal<
  Normalize<InferRequestType<ServerPost>>,
  Normalize<InferRequestType<PublicPost>>
>>;
type _PostResponse = Assert<Equal<
  InferResponseType<ServerPost, 201>,
  InferResponseType<PublicPost, 201>
>>;
type _PostStatus = Assert<Equal<
  Awaited<ReturnType<ServerPost>>["status"],
  Awaited<ReturnType<PublicPost>>["status"]
>>;
