export type PrincipalKind =
  | "user"
  | "space_agent"
  | "service"
  | "system"
  | "tenant_worker";

export interface User {
  id: string;
  principal_id?: string;
  email: string;
  name: string;
  username: string;
  principal_kind?: PrincipalKind;
  bio: string | null;
  picture: string | null;
  trust_tier: string;
  setup_completed: boolean;
  created_at: string;
  updated_at: string;
}
