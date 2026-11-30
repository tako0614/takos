export type SecurityPosture = "standard" | "restricted_egress";

export const MAX_WORKSPACE_ID_CHARACTERS = 128;
export const MAX_WORKSPACE_SLUG_CHARACTERS = 32;
export const MAX_WORKSPACE_NAME_CHARACTERS = 120;
export const MAX_WORKSPACE_DESCRIPTION_CHARACTERS = 2_000;

/** Public Takos Workspace record. */
export interface Space {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  is_default: boolean;
  security_posture: SecurityPosture;
  created_at: string;
  updated_at: string;
}
