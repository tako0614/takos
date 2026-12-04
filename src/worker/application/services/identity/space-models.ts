import type { SqlDatabaseBinding } from "../../../shared/types/bindings.ts";
import { updateSqlWorkspaceModelSettings } from "../../../adapters/workspaces/index.ts";
import { BadRequestError } from "@takos/worker-platform-utils/errors";
import {
  getModelBackend,
  isModelSelectable,
  type ModelBackend,
  type ModelCatalog,
  normalizeModelId,
  resolveModelCatalog,
} from "../agent/model-catalog.ts";

export { getWorkspaceModelSettings, spaceModelDeps } from "./space-crud-read.ts";

interface SelectableWorkspaceModel {
  model: string;
  catalog: ModelCatalog;
}

const VALID_MODEL_BACKENDS: readonly ModelBackend[] = ["openai", "anthropic", "google"];

export function parseWorkspaceModelBackend(input: string): ModelBackend {
  const backend = input.toLowerCase().trim() as ModelBackend;
  if (!VALID_MODEL_BACKENDS.includes(backend)) {
    throw new BadRequestError("Invalid model backend");
  }
  return backend;
}

export async function validateSelectableWorkspaceModel(
  env: Parameters<typeof resolveModelCatalog>[0],
  requestedModel: string,
): Promise<SelectableWorkspaceModel> {
  const model = normalizeModelId(requestedModel);
  if (!model) {
    throw new BadRequestError("Invalid model");
  }
  const catalog = await resolveModelCatalog(env);
  if (!isModelSelectable(catalog, model)) {
    throw new BadRequestError("Model is not available");
  }
  return { model, catalog };
}

export function chooseWorkspaceModel(
  selection: SelectableWorkspaceModel,
  requestedBackend?: string,
): SelectableWorkspaceModel & { backend: ModelBackend } {
  const inferredBackend = getModelBackend(selection.model);
  const backend = requestedBackend
    ? parseWorkspaceModelBackend(requestedBackend)
    : inferredBackend;
  if (backend !== inferredBackend) {
    throw new BadRequestError("Model backend does not match model");
  }
  return { ...selection, backend };
}

export async function updateWorkspaceModel(
  db: SqlDatabaseBinding,
  principalId: string,
  spaceId: string,
  model: string,
  modelBackend: string,
): Promise<boolean> {
  return await updateSqlWorkspaceModelSettings(db, principalId, spaceId, {
    model,
    backend: modelBackend,
    updatedAt: new Date().toISOString(),
  });
}
