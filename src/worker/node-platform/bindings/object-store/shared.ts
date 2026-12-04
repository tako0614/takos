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

export type LocalObjectStoreListOptions = {
  prefix?: string;
  limit?: number;
  cursor?: string;
};

export function selectLocalObjectPage(
  options: LocalObjectStoreListOptions | undefined,
  sortedMatches: (prefix: string) => string[],
) {
  const prefix = options?.prefix ?? "";
  const limit = options?.limit ?? 1000;
  const offset = options?.cursor
    ? Number.parseInt(options.cursor, 10) || 0
    : 0;
  const keys = sortedMatches(prefix);
  const page = keys.slice(offset, offset + limit);
  const nextOffset = offset + page.length;
  return { page, nextOffset, keys };
}

type MultipartPart = { partNumber: number; etag: string };

export function assembleLocalMultipartParts<Part extends { etag: string }>(
  parts: readonly MultipartPart[],
  lookupPart: (part: MultipartPart) => Part | undefined,
  readPartBytes: (part: Part) => ArrayBuffer,
): ArrayBuffer {
  const orderedParts = [...parts].sort((a, b) => a.partNumber - b.partNumber);
  const buffers: Uint8Array[] = [];
  const seen = new Set<number>();
  let totalLength = 0;

  for (const part of orderedParts) {
    if (seen.has(part.partNumber)) {
      throw new Error(
        `Multipart upload has duplicate part ${part.partNumber}`,
      );
    }
    seen.add(part.partNumber);

    const storedPart = lookupPart(part);
    if (!storedPart) {
      throw new Error(`Multipart upload is missing part ${part.partNumber}`);
    }
    if (storedPart.etag !== part.etag) {
      throw new Error(
        `Multipart upload part ${part.partNumber} etag mismatch`,
      );
    }
    const bytes = new Uint8Array(readPartBytes(storedPart));
    buffers.push(bytes);
    totalLength += bytes.byteLength;
  }

  const merged = new Uint8Array(totalLength);
  let offset = 0;
  for (const buffer of buffers) {
    merged.set(buffer, offset);
    offset += buffer.byteLength;
  }
  return merged.buffer;
}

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
