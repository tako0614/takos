/**
 * Space Storage Service
 *
 * Provides file and folder storage capabilities for spaces.
 * Uses object store for object storage and SQL store for metadata.
 */

import {
  accountStorageFiles,
  type SqlDatabaseLike,
} from "../../../infra/db/index.ts";
import { and, eq } from "drizzle-orm";
import {
  cleanupOrphanedUploads,
  deleteR2Objects,
  deleteStorageRowsByDescendantPath,
  listDescendantFileR2Keys,
} from "./space-storage-cleanup.ts";
import {
  confirmUpload,
  createFileWithContent,
  uploadPendingFileContent,
  writeFileContent,
} from "./space-storage-content.ts";
import {
  detectTextFromContent,
  readFileContent,
} from "./space-storage-content-read.ts";
import {
  findStorageFileR2KeyById,
  getStorageDownloadMetadata,
  getStorageItem,
  getStorageItemByPath,
  listStorageFiles,
  listStorageFilesForArchive,
  type ListStorageFilesResult,
  loadStorageItemResponse,
  requireStorageItemResponse,
  resolveStorageCreateContext,
  withStorageConflict,
} from "./space-storage-metadata.ts";
import { escapeSqlLike } from "./space-storage-paths.ts";
import {
  moveAndRenameStorageItem,
  moveStorageItem,
  renameStorageItem,
} from "./space-storage-tree.ts";
import {
  buildR2Key,
  type BulkDeleteStorageResult,
  type CreateFileInput,
  type CreateFolderInput,
  type DownloadUrlResponse,
  FILE_URL_EXPIRY_SECONDS,
  getStorageDb,
  MAX_CONTENT_SIZE,
  MAX_FILE_SIZE,
  MAX_LIST_ITEMS,
  MAX_PATH_LENGTH,
  MAX_ZIP_ENTRIES,
  type MoveInput,
  R2_KEY_PREFIX,
  type RenameInput,
  StorageError,
  type StorageFileResponse,
  type UploadUrlResponse,
} from "./space-storage-shared.ts";

export async function createFolder(
  d1: SqlDatabaseLike,
  spaceId: string,
  userId: string,
  input: CreateFolderInput,
): Promise<StorageFileResponse> {
  const db = getStorageDb(d1);
  const { name, parentId, path } = await resolveStorageCreateContext(
    db,
    spaceId,
    input,
    {
      invalidNameMessage: "Invalid folder name",
      missingParentMessage: "Parent folder not found",
    },
  );
  const id = crypto.randomUUID();
  const timestamp = new Date().toISOString();
  await withStorageConflict(async () => {
    await db.insert(accountStorageFiles).values({
      id,
      accountId: spaceId,
      parentId,
      name,
      path,
      type: "folder",
      size: 0,
      uploadedByAccountId: userId,
      createdAt: timestamp,
      updatedAt: timestamp,
    });
  });
  return await loadStorageItemResponse(d1, spaceId, id);
}

export async function createFileRecord(
  d1: SqlDatabaseLike,
  spaceId: string,
  userId: string,
  input: CreateFileInput,
): Promise<{ file: StorageFileResponse; r2Key: string }> {
  const db = getStorageDb(d1);
  const { size, mimeType, sha256 } = input;
  if (size > MAX_FILE_SIZE) {
    throw new StorageError(
      `File size exceeds maximum of ${MAX_FILE_SIZE / 1024 / 1024}MB`,
      "TOO_LARGE",
    );
  }
  const { name, parentId, path } = await resolveStorageCreateContext(
    db,
    spaceId,
    input,
    {
      invalidNameMessage: "Invalid file name",
      missingParentMessage: "Parent folder not found",
    },
  );
  const id = crypto.randomUUID();
  const r2Key = buildR2Key(spaceId, id);
  const timestamp = new Date().toISOString();
  await withStorageConflict(async () => {
    await db.insert(accountStorageFiles).values({
      id,
      accountId: spaceId,
      parentId,
      name,
      path,
      type: "file",
      size,
      mimeType: mimeType || null,
      r2Key,
      sha256: sha256 || null,
      uploadedByAccountId: userId,
      createdAt: timestamp,
      updatedAt: timestamp,
    });
  });
  return { file: await loadStorageItemResponse(d1, spaceId, id), r2Key };
}

export async function deleteStorageItem(
  d1: SqlDatabaseLike,
  spaceId: string,
  fileId: string,
): Promise<string[]> {
  const db = getStorageDb(d1);
  const file = await requireStorageItemResponse(d1, spaceId, fileId);
  const r2KeysToDelete: string[] = [];
  if (file.type === "folder") {
    r2KeysToDelete.push(
      ...(await listDescendantFileR2Keys(db, spaceId, file.path)),
    );
    await deleteStorageRowsByDescendantPath(db, spaceId, file.path);
  } else {
    const r2Key = await findStorageFileR2KeyById(db, spaceId, fileId);
    if (r2Key) r2KeysToDelete.push(r2Key);
  }
  await db.delete(accountStorageFiles).where(
    and(
      eq(accountStorageFiles.id, fileId),
      eq(accountStorageFiles.accountId, spaceId),
    ),
  );
  return r2KeysToDelete;
}

export async function bulkDeleteStorageItems(
  d1: SqlDatabaseLike,
  spaceId: string,
  fileIds: string[],
): Promise<BulkDeleteStorageResult> {
  const allR2Keys: string[] = [];
  const failedIds: string[] = [];
  let deletedCount = 0;
  for (const fileId of fileIds) {
    try {
      const keys = await deleteStorageItem(d1, spaceId, fileId);
      allR2Keys.push(...keys);
      deletedCount += 1;
    } catch {
      failedIds.push(fileId);
    }
  }
  return { r2Keys: allR2Keys, deletedCount, failedIds };
}

export {
  cleanupOrphanedUploads,
  confirmUpload,
  createFileWithContent,
  deleteR2Objects,
  detectTextFromContent,
  escapeSqlLike,
  getStorageDownloadMetadata,
  getStorageItem,
  getStorageItemByPath,
  listStorageFiles,
  listStorageFilesForArchive,
  moveAndRenameStorageItem,
  moveStorageItem,
  readFileContent,
  renameStorageItem,
  uploadPendingFileContent,
  writeFileContent,
};

export {
  FILE_URL_EXPIRY_SECONDS,
  MAX_CONTENT_SIZE,
  MAX_FILE_SIZE,
  MAX_LIST_ITEMS,
  MAX_PATH_LENGTH,
  MAX_ZIP_ENTRIES,
  R2_KEY_PREFIX,
  StorageError,
};

export type {
  BulkDeleteStorageResult,
  CreateFileInput,
  CreateFolderInput,
  DownloadUrlResponse,
  ListStorageFilesResult,
  MoveInput,
  RenameInput,
  StorageFileResponse,
  UploadUrlResponse,
};
