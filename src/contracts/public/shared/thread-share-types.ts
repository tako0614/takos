/** Public record returned by authenticated thread-share endpoints. */
export type ThreadShareMode = "public" | "password";

export type ThreadShareRecord = {
  id: string;
  thread_id: string;
  space_id: string;
  created_by: string | null;
  token: string;
  mode: ThreadShareMode;
  expires_at: string | null;
  revoked_at: string | null;
  last_accessed_at: string | null;
  created_at: string;
};
