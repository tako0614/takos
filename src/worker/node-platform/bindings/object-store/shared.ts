import type {
  ObjectStoreBinding,
  ObjectStoreObject,
  ObjectStoreObjectBody,
} from "../../../shared/types/bindings.ts";

export type LocalObjectStoreMultipartUpload = {
  key: string;
  uploadId: string;
  uploadPart(
    partNumber: number,
    value: ReadableStream | ArrayBuffer | ArrayBufferView | string | Blob,
    options?: { ssecKey?: ArrayBuffer | string },
  ): Promise<{ partNumber: number; etag: string }>;
  abort(): Promise<void>;
  complete(
    uploadedParts: Array<{ partNumber: number; etag: string }>,
  ): Promise<ObjectStoreObject>;
};

export type LocalObjectStoreBinding =
  & Omit<
    ObjectStoreBinding,
    "createMultipartUpload" | "resumeMultipartUpload"
  >
  & {
    createMultipartUpload(
      key: string,
      options?: {
        customMetadata?: Record<string, string>;
        httpMetadata?: Record<string, string> | Headers;
        storageClass?: string;
      },
    ): Promise<LocalObjectStoreMultipartUpload>;
    resumeMultipartUpload(
      key: string,
      uploadId: string,
    ): LocalObjectStoreMultipartUpload;
  };

export async function toBuffer(
  value: ReadableStream | ArrayBuffer | ArrayBufferView | string | Blob | null,
): Promise<ArrayBuffer> {
  if (value === null) return new ArrayBuffer(0);
  if (typeof value === "string") return new TextEncoder().encode(value).buffer;
  if (value instanceof ArrayBuffer) return value;
  if (ArrayBuffer.isView(value)) {
    return value.buffer.slice(
      value.byteOffset,
      value.byteOffset + value.byteLength,
    ) as ArrayBuffer;
  }
  if (value instanceof Blob) return value.arrayBuffer();
  return new Response(value).arrayBuffer();
}

export function normalizeHttpMetadata(
  metadata?: Record<string, string> | Headers,
): Record<string, string> {
  if (!metadata) return {};
  if (metadata instanceof Headers) {
    return Object.fromEntries(metadata.entries());
  }
  return { ...metadata };
}

export function createLocalObjectStoreObject({
  key,
  bytes,
  blob,
  size,
  etag,
  uploaded,
  httpMetadata,
  customMetadata,
  storageClass,
}: {
  key: string;
  bytes: ArrayBuffer;
  blob: Blob;
  size: number;
  etag: string;
  uploaded: Date;
  httpMetadata: Record<string, string>;
  customMetadata: Record<string, string>;
  storageClass: string;
}): ObjectStoreObjectBody {
  return {
    key,
    version: "local",
    size,
    etag,
    httpEtag: etag,
    uploaded,
    checksums: { toJSON: () => ({}) },
    httpMetadata,
    customMetadata,
    storageClass,
    range: undefined,
    body: blob.stream(),
    bodyUsed: false,
    async arrayBuffer() {
      return bytes.slice(0);
    },
    async bytes() {
      return new Uint8Array(bytes.slice(0));
    },
    async text() {
      return new TextDecoder().decode(bytes);
    },
    async json<T>() {
      return JSON.parse(new TextDecoder().decode(bytes)) as T;
    },
    async blob() {
      return blob;
    },
    writeHttpMetadata(headers: Headers) {
      for (const [name, value] of Object.entries(httpMetadata)) {
        headers.set(name, value);
      }
    },
  };
}
