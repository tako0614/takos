import type { SqlDatabaseBinding } from "../../../shared/types/bindings.ts";
import type { User } from "../../../shared/types/index.ts";
import { accounts, getDb as realGetDb } from "../../../infra/db/index.ts";
import { eq } from "drizzle-orm";
import { projectAccountUser } from "./account-user-projection.ts";

interface UserCacheContext {
  get(key: "user"): User | undefined;
  set(key: "user", value: User): void;
  env: { DB: SqlDatabaseBinding };
}

const MAX_USER_ID_LENGTH = 128;
const USER_ID_PATTERN = /^[a-z0-9_-]+$/i;

export const userCacheDeps = {
  getDb: realGetDb,
};

function normalizeUserId(userId: unknown): string | null {
  if (typeof userId !== "string") return null;
  const value = userId.trim();
  if (!value) return null;
  if (value.length > MAX_USER_ID_LENGTH) return null;
  if (!USER_ID_PATTERN.test(value)) return null;
  return value;
}

export function isValidUserId(userId: unknown): userId is string {
  return normalizeUserId(userId) !== null;
}

export async function getCachedUser<C extends UserCacheContext>(
  c: C,
  userId: string,
): Promise<User | null> {
  const normalizedUserId = normalizeUserId(userId);
  if (!normalizedUserId) {
    return null;
  }

  const cachedUser = c.get("user");
  if (cachedUser && cachedUser.id === normalizedUserId) {
    return cachedUser;
  }

  const db = userCacheDeps.getDb(c.env.DB);
  const row = await db.select().from(accounts).where(
    eq(accounts.id, normalizedUserId),
  ).get();

  if (row && row.status === "active") {
    const user = projectAccountUser(row);
    c.set("user", user);
    return user;
  }

  return null;
}
