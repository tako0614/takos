import type { ArtifactType } from "../../../contracts/public/shared/artifact-types.ts";

export type { ArtifactType } from "../../../contracts/public/shared/artifact-types.ts";

export interface Artifact {
  id: string;
  run_id: string;
  space_id: string;
  type: ArtifactType;
  title: string | null;
  content: string | null;
  file_id: string | null;
  metadata: string;
  created_at: string;
}
