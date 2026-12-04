import type {
  ObjectStoreBinding,
  SqlDatabaseBinding,
} from "../../../shared/types/bindings.ts";
import {
  getStorageDb,
  MAX_CONTENT_SIZE,
  StorageError,
  type StorageFileResponse,
  toApiResponse,
} from "./space-storage-shared.ts";
import { requireStorageFileRowById } from "./space-storage-metadata.ts";

export function detectTextFromContent(buf: ArrayBuffer): boolean {
  const bytes = new Uint8Array(buf, 0, Math.min(buf.byteLength, 8192));
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 0) return false;
  }
  return true;
}

function arrayBufferToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  const chunkSize = 8192;
  const chunks: string[] = [];
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    chunks.push(String.fromCharCode(...slice));
  }
  return btoa(chunks.join(""));
}

export async function readFileContent(
  d1: SqlDatabaseBinding,
  r2Bucket: ObjectStoreBinding,
  spaceId: string,
  fileId: string,
  maxSize: number = MAX_CONTENT_SIZE,
): Promise<
  { content: string; encoding: "utf-8" | "base64"; file: StorageFileResponse }
> {
  const db = getStorageDb(d1);
  const fileRecord = await requireStorageFileRowById(db, spaceId, fileId, {
    notFoundMessage: "File not found",
    missingContentMessage: "File has no storage content",
  });
  if (fileRecord.size > maxSize) {
    throw new StorageError(
      `File too large (${fileRecord.size} bytes, max ${maxSize})`,
      "TOO_LARGE",
    );
  }
  const obj = await r2Bucket.get(fileRecord.r2Key);
  if (!obj) {
    throw new StorageError("File content not found in storage", "NOT_FOUND");
  }
  const file = toApiResponse(fileRecord);
  const buf = await obj.arrayBuffer();
  if (detectTextFromContent(buf)) {
    return {
      content: new TextDecoder().decode(buf),
      encoding: "utf-8",
      file,
    };
  }
  return { content: arrayBufferToBase64(buf), encoding: "base64", file };
}
