import type { ToolHandler } from "../tool-definitions.ts";
import { bindToolFamily } from "./define-tools.ts";
import type { ArtifactType } from "../../../shared/types/index.ts";
import { artifacts, getDb } from "../../../infra/db/index.ts";
import { generateId } from "../../../shared/utils/index.ts";

export { CREATE_ARTIFACT } from "./define-tools.ts";

export const createArtifactHandler: ToolHandler = async (args, context) => {
  const type = args.type as ArtifactType;
  const title = args.title as string;
  const content = args.content as string;

  const id = generateId();
  const now = new Date().toISOString();

  const db = getDb(context.db);
  await db.insert(artifacts).values({
    id,
    runId: context.runId,
    accountId: context.spaceId,
    type,
    title,
    content,
    metadata: "{}",
    createdAt: now,
  });

  return `Created artifact: ${title} (${type})`;
};

export const { tools: ARTIFACT_TOOLS, handlers: ARTIFACT_HANDLERS } =
  bindToolFamily("artifact", {
  CREATE_ARTIFACT: createArtifactHandler,
});
