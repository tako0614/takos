import type { accounts } from "../../../infra/db/schema-accounts.ts";
import type { SelectOf } from "../../../shared/types/drizzle-utils.ts";
import type { User } from "../../../shared/types/index.ts";
import { textDate } from "../../../shared/utils/db-guards.ts";

type AccountUserRow = Pick<
  SelectOf<typeof accounts>,
  | "id"
  | "email"
  | "name"
  | "slug"
  | "bio"
  | "picture"
  | "trustTier"
  | "setupCompleted"
  | "createdAt"
  | "updatedAt"
>;

export function projectAccountUser(row: AccountUserRow): User {
  return {
    id: row.id,
    principal_id: undefined,
    email: row.email ?? "",
    name: row.name,
    username: row.slug,
    principal_kind: "user",
    bio: row.bio,
    picture: row.picture,
    trust_tier: row.trustTier,
    setup_completed: row.setupCompleted,
    created_at: textDate(row.createdAt),
    updated_at: textDate(row.updatedAt),
  };
}
