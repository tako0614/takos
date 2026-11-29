import type { InferRequestType, InferResponseType, hc } from "hono/client";
import type { ExactApiRoutes } from "../../../../../contracts/public/rpc-types.ts";
import type storageUploads from "../storage-uploads.ts";
import type storageDownloads from "../storage-downloads.ts";

type Equal<Left, Right> =
  (<Value>() => Value extends Left ? 1 : 2) extends
    (<Value>() => Value extends Right ? 1 : 2) ? true : false;
type Assert<Value extends true> = Value;

// Hono presents path parameters and JSON/query inputs as intersections.
// Flatten presentation without dropping requiredness or unexpected keys.
type Normalize<Request> = Request extends object
  ? { [Key in keyof Request]: Normalize<Request[Key]> }
  : Request;

type Uploads = ReturnType<typeof hc<typeof storageUploads>>;
type Downloads = ReturnType<typeof hc<typeof storageDownloads>>;
type Public = ReturnType<typeof hc<ExactApiRoutes>>;

type ServerUpload = Uploads[":spaceId"]["storage"]["upload-url"]["$post"];
type PublicUpload = Public["spaces"][":spaceId"]["storage"]["upload-url"]["$post"];
type ServerConfirm = Uploads[":spaceId"]["storage"]["confirm-upload"]["$post"];
type PublicConfirm = Public["spaces"][":spaceId"]["storage"]["confirm-upload"]["$post"];
type ServerDownload = Downloads[":spaceId"]["storage"]["download-url"]["$get"];
type PublicDownload = Public["spaces"][":spaceId"]["storage"]["download-url"]["$get"];

type _UploadRequest = Assert<Equal<
  Normalize<InferRequestType<ServerUpload>>,
  Normalize<InferRequestType<PublicUpload>>
>>;
type _UploadSuccess = Assert<Equal<
  Normalize<InferResponseType<ServerUpload, 201>>,
  Normalize<InferResponseType<PublicUpload, 201>>
>>;
type _ConfirmRequest = Assert<Equal<
  Normalize<InferRequestType<ServerConfirm>>,
  Normalize<InferRequestType<PublicConfirm>>
>>;
type _ConfirmSuccess = Assert<Equal<
  Normalize<InferResponseType<ServerConfirm, 200>>,
  Normalize<InferResponseType<PublicConfirm, 200>>
>>;
type _DownloadRequest = Assert<Equal<
  Normalize<InferRequestType<ServerDownload>>,
  Normalize<InferRequestType<PublicDownload>>
>>;
type _DownloadSuccess = Assert<Equal<
  Normalize<InferResponseType<ServerDownload, 200>>,
  Normalize<InferResponseType<PublicDownload, 200>>
>>;
