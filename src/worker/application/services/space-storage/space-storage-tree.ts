import type { SqlDatabaseBinding } from "../../../shared/types/bindings.ts";
import { accountStorageFiles } from "../../../infra/db/index.ts";
import { and, eq } from "drizzle-orm";
import {
  getStorageDb,
  type MoveInput,
  type RenameInput,
  StorageError,
  type StorageFileResponse,
} from "./space-storage-shared.ts";
import {
  buildFullPath,
  ensureValidStorageName,
  escapeSqlLike,
  getParentPath,
  validateFullPath,
} from "./space-storage-paths.ts";
import {
  loadStorageItemResponse,
  requireStorageItemResponse,
  resolveStorageParentContext,
  withStorageConflict,
} from "./space-storage-metadata.ts";
import {
  logPathMutationRollbackFailure,
  revertParentUpdate,
} from "./space-storage-cleanup.ts";

async function updateDescendantPaths(
  d1: SqlDatabaseBinding,
  spaceId: string,
  oldPath: string,
  newPath: string,
  now: string,
): Promise<void> {
  const oldPrefix = `${oldPath}/`;
  const newPrefix = `${newPath}/`;
  await d1.prepare(
    `UPDATE account_storage_files SET path = ? || SUBSTR(path, ?), updated_at = ? WHERE account_id = ? AND path LIKE ? ESCAPE '\\'`,
  )
    .bind(
      newPrefix,
      oldPrefix.length + 1,
      now,
      spaceId,
      `${escapeSqlLike(oldPrefix)}%`,
    )
    .run();
}

async function applyStoragePathMutation(
  d1: SqlDatabaseBinding,
  spaceId: string,
  file: StorageFileResponse,
  input: {
    name: string;
    path: string;
    parentId: string | null;
    rollbackLabel: "Rename" | "Move";
  },
): Promise<StorageFileResponse> {
  const db = getStorageDb(d1);
  const timestamp = new Date().toISOString();
  await withStorageConflict(async () => {
    await db.update(accountStorageFiles).set({
      name: input.name,
      parentId: input.parentId,
      path: input.path,
      updatedAt: timestamp,
    }).where(
      and(
        eq(accountStorageFiles.id, file.id),
        eq(accountStorageFiles.accountId, spaceId),
      ),
    );
  });

  if (file.type === "folder") {
    try {
      await updateDescendantPaths(
        d1,
        spaceId,
        file.path,
        input.path,
        timestamp,
      );
    } catch (err) {
      try {
        await revertParentUpdate(
          db,
          spaceId,
          file.id,
          file.name,
          file.path,
          file.parent_id,
          file.updated_at,
        );
      } catch (rollbackError) {
        logPathMutationRollbackFailure(input.rollbackLabel, rollbackError);
      }
      throw err;
    }
  }

  return await loadStorageItemResponse(d1, spaceId, file.id);
}

function buildStorageMovePath(
  file: StorageFileResponse,
  normalizedParentPath: string,
  name: string,
): string {
  const path = buildFullPath(normalizedParentPath, name);
  validateFullPath(path);
  if (
    file.type === "folder" &&
    (normalizedParentPath === file.path ||
      normalizedParentPath.startsWith(`${file.path}/`))
  ) {
    throw new StorageError("Cannot move a folder into itself", "VALIDATION");
  }
  return path;
}

export async function renameStorageItem(
  d1: SqlDatabaseBinding,
  spaceId: string,
  fileId: string,
  input: RenameInput,
): Promise<StorageFileResponse> {
  const { name } = input;
  ensureValidStorageName(name, "Invalid name");
  const file = await requireStorageItemResponse(d1, spaceId, fileId);
  const parentPath = getParentPath(file.path);
  const newPath = buildFullPath(parentPath, name);
  validateFullPath(newPath);
  return await applyStoragePathMutation(d1, spaceId, file, {
    name,
    path: newPath,
    parentId: file.parent_id,
    rollbackLabel: "Rename",
  });
}

export async function moveStorageItem(
  d1: SqlDatabaseBinding,
  spaceId: string,
  fileId: string,
  input: MoveInput,
): Promise<StorageFileResponse> {
  const db = getStorageDb(d1);
  const file = await requireStorageItemResponse(d1, spaceId, fileId);
  const { normalizedParentPath, parentId: newParentId } =
    await resolveStorageParentContext(
      db,
      spaceId,
      input.parentPath,
      "Destination folder not found",
    );
  const newPath = buildStorageMovePath(file, normalizedParentPath, file.name);
  return await applyStoragePathMutation(d1, spaceId, file, {
    name: file.name,
    path: newPath,
    parentId: newParentId,
    rollbackLabel: "Move",
  });
}

export async function moveAndRenameStorageItem(
  d1: SqlDatabaseBinding,
  spaceId: string,
  fileId: string,
  input: { parentPath: string; name: string },
): Promise<StorageFileResponse> {
  const db = getStorageDb(d1);
  const file = await requireStorageItemResponse(d1, spaceId, fileId);
  const name = ensureValidStorageName(input.name, "Invalid name");
  const { normalizedParentPath, parentId } = await resolveStorageParentContext(
    db,
    spaceId,
    input.parentPath,
    "Destination folder not found",
  );
  const path = buildStorageMovePath(file, normalizedParentPath, name);
  return await applyStoragePathMutation(d1, spaceId, file, {
    name,
    path,
    parentId,
    rollbackLabel: "Move",
  });
}
