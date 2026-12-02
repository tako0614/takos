import type { PublicThreadShareResponse } from "../../../../contracts/public/rpc-types.ts";
import type { SqlDatabaseBinding } from "../../../shared/types/bindings.ts";
import type { SelectOf } from "../../../shared/types/drizzle-utils.ts";
import type {
  ThreadShareMode,
  ThreadShareRecord,
} from "../../../shared/types/thread-shares.ts";
import { BadRequestError } from "@takos/worker-platform-utils/errors";
import { base64UrlEncode } from "../../../shared/utils/index.ts";
import { hashPassword, verifyPassword } from "../identity/auth-utils.ts";
import { getDb, messages, threadShares, threads } from "../../../infra/db/index.ts";
import { and, asc, desc, eq, isNull } from "drizzle-orm";

export type {
  ThreadShareMode,
  ThreadShareRecord,
} from "../../../shared/types/thread-shares.ts";

export const threadShareDeps = {
  getDb,
  base64UrlEncode,
  hashPassword,
  verifyPassword,
  now: () => new Date().toISOString(),
  randomUUID: () => crypto.randomUUID(),
};

function toRecord(row: SelectOf<typeof threadShares>): ThreadShareRecord {
  return {
    id: row.id,
    thread_id: row.threadId,
    space_id: row.accountId,
    created_by: row.createdByAccountId,
    token: row.token,
    mode: (row.mode === "password" ? "password" : "public") as ThreadShareMode,
    expires_at: row.expiresAt,
    revoked_at: row.revokedAt,
    last_accessed_at: row.lastAccessedAt,
    created_at: row.createdAt,
  };
}

export function generateThreadShareToken(): string {
  // 24 random bytes -> 32-char base64url (no padding)
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return threadShareDeps.base64UrlEncode(bytes);
}

export async function createThreadShare(params: {
  db: SqlDatabaseBinding;
  threadId: string;
  spaceId: string;
  createdBy: string;
  mode: ThreadShareMode;
  password?: string | null;
  expiresAt?: string | null; // ISO
}): Promise<{ share: ThreadShareRecord; passwordRequired: boolean }> {
  const { db: d1, threadId, spaceId, createdBy } = params;
  const mode = params.mode;
  const token = generateThreadShareToken();
  const id = threadShareDeps.randomUUID();

  let passwordHash: string | null = null;
  if (mode === "password") {
    const pw = (params.password || "").trim();
    if (pw.length < 8) {
      throw new BadRequestError("Password is required (min 8 characters)");
    }
    passwordHash = await threadShareDeps.hashPassword(pw);
  }

  let expiresAt: string | null = null;
  if (params.expiresAt) {
    const d = new Date(params.expiresAt);
    if (Number.isNaN(d.getTime())) {
      throw new BadRequestError("Invalid expires_at");
    }
    if (d.getTime() <= Date.parse(threadShareDeps.now())) {
      throw new BadRequestError("expires_at must be in the future");
    }
    expiresAt = d.toISOString();
  }

  const createdAt = threadShareDeps.now();
  const db = threadShareDeps.getDb(d1);

  await db.insert(threadShares).values({
    id,
    threadId,
    accountId: spaceId,
    createdByAccountId: createdBy,
    token,
    mode,
    passwordHash,
    expiresAt,
    revokedAt: null,
    lastAccessedAt: null,
    createdAt,
  });

  const row = await db.select()
    .from(threadShares)
    .where(eq(threadShares.id, id))
    .get();

  if (!row) {
    throw new Error(
      `Failed to create share for thread ${threadId} (mode=${mode}, space=${spaceId}): inserted row was not readable`,
    );
  }

  return {
    share: toRecord(row),
    passwordRequired: mode === "password",
  };
}

export async function listThreadShares(
  d1: SqlDatabaseBinding,
  threadId: string,
): Promise<ThreadShareRecord[]> {
  const db = threadShareDeps.getDb(d1);
  const rows = await db.select()
    .from(threadShares)
    .where(eq(threadShares.threadId, threadId))
    .orderBy(desc(threadShares.createdAt))
    .all();

  return rows.map(toRecord);
}

export async function revokeThreadShare(params: {
  db: SqlDatabaseBinding;
  threadId: string;
  shareId: string;
}): Promise<boolean> {
  const { db: d1, threadId, shareId } = params;
  const revokedAt = threadShareDeps.now();
  const db = threadShareDeps.getDb(d1);

  const result = await db.update(threadShares)
    .set({ revokedAt })
    .where(and(
      eq(threadShares.id, shareId),
      eq(threadShares.threadId, threadId),
      isNull(threadShares.revokedAt),
    ))
    .returning({ id: threadShares.id });

  return result.length > 0;
}

export async function getThreadShareByToken(
  d1: SqlDatabaseBinding,
  token: string,
): Promise<(ThreadShareRecord & { password_hash: string | null }) | null> {
  const db = threadShareDeps.getDb(d1);
  const row = await db.select()
    .from(threadShares)
    .where(eq(threadShares.token, token))
    .get();

  if (!row) return null;
  if (row.revokedAt) return null;
  if (row.expiresAt) {
    const t = Date.parse(row.expiresAt);
    if (Number.isFinite(t) && t <= Date.parse(threadShareDeps.now())) {
      return null;
    }
  }

  return {
    ...toRecord(row),
    password_hash: row.passwordHash,
  };
}

export async function markThreadShareAccessed(
  d1: SqlDatabaseBinding,
  shareId: string,
): Promise<void> {
  const db = threadShareDeps.getDb(d1);
  await db.update(threadShares)
    .set({ lastAccessedAt: threadShareDeps.now() })
    .where(eq(threadShares.id, shareId));
}

type SharedMessageRow = {
  id: string;
  role: string;
  content: string;
  sequence: number;
  createdAt: string;
};

function sanitizeSharedMessages(messages: SharedMessageRow[]) {
  // Safety by default: do not expose system/tool messages in unauthenticated share views.
  return messages
    .filter((m): m is SharedMessageRow & { role: "user" | "assistant" } =>
      m.role === "user" || m.role === "assistant"
    )
    .map((m) => ({
      id: m.id,
      role: m.role,
      content: m.content,
      sequence: m.sequence,
      created_at: m.createdAt,
    }));
}

async function buildSharedThreadPayload(
  d1: SqlDatabaseBinding,
  threadId: string,
  token: string,
) {
  const db = getDb(d1);

  const thread = await db.select({
    id: threads.id,
    title: threads.title,
    status: threads.status,
    createdAt: threads.createdAt,
    updatedAt: threads.updatedAt,
  }).from(threads).where(eq(threads.id, threadId)).get();

  if (!thread || thread.status === "deleted") {
    return null;
  }

  const messageRows = await db.select({
    id: messages.id,
    role: messages.role,
    content: messages.content,
    sequence: messages.sequence,
    createdAt: messages.createdAt,
  }).from(messages).where(eq(messages.threadId, threadId)).orderBy(
    asc(messages.sequence),
  ).all();

  return {
    token,
    thread: {
      id: thread.id,
      title: thread.title,
      created_at: thread.createdAt,
      updated_at: thread.updatedAt,
    },
    messages: sanitizeSharedMessages(messageRows),
  };
}

export async function readPublicThreadShare(params: {
  db: SqlDatabaseBinding;
  token: string;
  password?: string | null;
}): Promise<
  PublicThreadShareResponse | {
    error: "not_found" | "password_required" | "forbidden";
  }
> {
  const { db, token } = params;
  const share = await getThreadShareByToken(db, token);
  if (!share) return { error: "not_found" };

  if (share.mode === "password") {
    const pw = (params.password || "").trim();
    if (!pw) {
      return { error: "password_required" };
    }
    if (!share.password_hash) {
      return { error: "forbidden" };
    }
    const ok = await threadShareDeps.verifyPassword(pw, share.password_hash);
    if (!ok) return { error: "forbidden" };
  }

  await markThreadShareAccessed(db, share.id);

  const payload = await buildSharedThreadPayload(db, share.thread_id, token);
  if (!payload) return { error: "not_found" };

  return {
    share: {
      mode: share.mode,
      expires_at: share.expires_at,
      created_at: share.created_at,
    },
    ...payload,
  };
}
