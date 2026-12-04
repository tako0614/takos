import { eq } from "drizzle-orm";
import { createWorkerWorkspaceCore } from "../../../adapters/workspaces/index.ts";
import { accounts, getDb, type SqlDatabaseLike } from "../../../infra/db/index.ts";
import type { SqlDatabaseBinding } from "../../../shared/types/bindings.ts";
import type { Env, SecurityPosture, Space } from "../../../shared/types/index.ts";
import { isValidOpaqueId } from "../../../shared/utils/db-guards.ts";
import {
  coreWorkspaceToSpace,
  type SpaceListItem,
} from "./space-crud-shared.ts";

export async function listWorkspacesForUser(
  env: Env,
  principalId: string,
): Promise<SpaceListItem[]> {
  if (!isValidOpaqueId(principalId)) return [];
  const rows = await createWorkerWorkspaceCore(env.DB).list(principalId);
  return rows.map(coreWorkspaceToSpace);
}

export async function getWorkspaceByIdOrSlug(
  db: SqlDatabaseLike,
  principalId: string,
  idOrSlug: string,
): Promise<Space | null> {
  if (!isValidOpaqueId(principalId) || !isValidOpaqueId(idOrSlug)) return null;
  const row = await createWorkerWorkspaceCore(db).resolve(
    principalId,
    idOrSlug,
  );
  return row ? coreWorkspaceToSpace(row) : null;
}

export async function loadSpaceById(
  db: SqlDatabaseLike,
  principalId: string,
  spaceId: string,
): Promise<Space | null> {
  return await getWorkspaceByIdOrSlug(db, principalId, spaceId);
}

interface ModelSettings {
  ai_model: string | null;
  model_backend: string | null;
  security_posture: SecurityPosture;
}

export const spaceModelDeps = {
  getDb,
  isValidOpaqueId,
};

export async function getWorkspaceModelSettings(
  db: SqlDatabaseBinding,
  spaceId: string,
): Promise<ModelSettings | null> {
  if (!spaceModelDeps.isValidOpaqueId(spaceId)) {
    return null;
  }

  const drizzle = spaceModelDeps.getDb(db);
  const row = await drizzle
    .select({
      ai_model: accounts.aiModel,
      model_backend: accounts.modelBackend,
      security_posture: accounts.securityPosture,
    })
    .from(accounts)
    .where(eq(accounts.id, spaceId))
    .limit(1)
    .get();

  return row
    ? {
      ai_model: row.ai_model,
      model_backend: row.model_backend,
      security_posture: row.security_posture === "restricted_egress"
        ? "restricted_egress"
        : "standard",
    }
    : null;
}
