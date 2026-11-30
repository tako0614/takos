export type { SpaceStorageFile, SpaceStorageFileType } from "../../../contracts/public/shared/storage-types.ts";

export type FileOrigin = "user" | "ai" | "system";
export type FileKind =
  | "source"
  | "config"
  | "doc"
  | "asset"
  | "artifact"
  | "temp";
export type FileVisibility = "private" | "workspace" | "public";

export interface SpaceFile {
  id: string;
  space_id: string;
  path: string;
  sha256: string | null;
  mime_type: string | null;
  size: number;
  origin: FileOrigin;
  kind: FileKind;
  visibility?: FileVisibility;
  indexed_at?: string | null;
  created_at: string;
  updated_at: string;
}
