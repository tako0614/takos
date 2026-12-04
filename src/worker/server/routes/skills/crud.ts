import { and, eq, ne } from "drizzle-orm";
import { z } from "zod";
import {
  BadRequestError,
  ConflictError,
  NotFoundError,
  ValidationError,
} from "@takos/worker-platform-utils/errors";
import { getDb } from "../../../infra/db/index.ts";
import { skills as skillsTable } from "../../../infra/db/schema.ts";
import { spaceAccess } from "../route-auth.ts";
import {
  createSkill,
  deleteSkillByName,
  getSkill,
  getSkillByName,
  listSkills,
  updateSkill,
  updateSkillByName,
  updateSkillEnabled,
  updateSkillEnabledByName,
} from "../../../application/services/skills/skills-custom.ts";
import {
  formatSkill,
  SkillMetadataValidationError,
} from "../../../application/services/skills/custom-skill-record.ts";
import { getSkillIdParam, type SkillsContext, type SkillsRouter } from "./context.ts";

const createSkillSchema = z.object({
  name: z.string().min(1, "name is required"),
  description: z.string().optional(),
  instructions: z.string().min(1, "instructions is required"),
  triggers: z.array(z.string()).optional(),
  metadata: z.record(z.unknown()).optional(),
});

const updateSkillSchema = z.object({
  name: z.string().min(1, "name must not be empty").optional(),
  description: z.string().optional(),
  instructions: z.string().min(1, "instructions must not be empty").optional(),
  triggers: z.array(z.string()).optional(),
  metadata: z.record(z.unknown()).optional(),
  enabled: z.boolean().optional(),
});

const patchSkillSchema = z.object({
  enabled: z.boolean().optional(),
});

function getSkillNameParam(c: SkillsContext): string {
  const skillName = c.req.param("skillName");
  if (!skillName) throw new Error("skillName param is required");
  return decodeURIComponent(skillName);
}

async function validateJson<T extends z.ZodTypeAny>(
  c: SkillsContext,
  schema: T,
): Promise<z.infer<T>> {
  const result = schema.safeParse(await c.req.json());
  if (!result.success) {
    throw new ValidationError("Validation error");
  }
  return result.data;
}

async function requireSkillByName(
  c: SkillsContext,
  skillName: string,
) {
  const { space } = c.get("access");
  const skill = await getSkillByName(
    c.env.DB,
    space.id,
    skillName,
  );
  if (!skill) {
    throw new NotFoundError("Skill");
  }
  return skill;
}

async function requireSkillById(
  c: SkillsContext,
  skillId: string,
) {
  const { space } = c.get("access");
  const skill = await getSkill(c.env.DB, space.id, skillId);
  if (!skill) {
    throw new NotFoundError("Skill");
  }
  return skill;
}

async function assertSkillNameAvailable(
  c: SkillsContext,
  name: string,
  exceptSkillId?: string,
) {
  const { space } = c.get("access");
  const db = getDb(c.env.DB);
  const conditions = [
    eq(skillsTable.accountId, space.id),
    eq(skillsTable.name, name.trim()),
  ];
  const existing = await db.select({ id: skillsTable.id }).from(skillsTable)
    .where(
      exceptSkillId
        ? and(...conditions, ne(skillsTable.id, exceptSkillId))
        : and(...conditions),
    )
    .get();

  if (existing) {
    throw new ConflictError("Skill with this name already exists");
  }
}

function rethrowSkillMutationError(error: unknown): never {
  if (error instanceof SkillMetadataValidationError) {
    throw new BadRequestError(error.message, error.details);
  }
  throw error;
}

async function listSkillsHandler(c: SkillsContext) {
  const { space } = c.get("access");
  const skillsList = await listSkills(c.env.DB, space.id);
  return c.json({ skills: skillsList });
}

async function createSkillHandler(c: SkillsContext) {
  const { space } = c.get("access");
  const body = await validateJson(c, createSkillSchema);
  await assertSkillNameAvailable(c, body.name);

  try {
    const skill = await createSkill(c.env.DB, space.id, body);
    return c.json(
      { skill: skill ? formatSkill(skill) : null },
      201,
    );
  } catch (error) {
    rethrowSkillMutationError(error);
  }
}

async function getSkillByNameHandler(c: SkillsContext) {
  const skill = await requireSkillByName(c, getSkillNameParam(c));
  return c.json({ skill: formatSkill(skill) });
}

async function getSkillByIdHandler(c: SkillsContext) {
  const skill = await requireSkillById(c, getSkillIdParam(c));
  return c.json({ skill: formatSkill(skill) });
}

async function updateSkillByNameHandler(c: SkillsContext) {
  const body = await validateJson(c, updateSkillSchema);
  const skillName = getSkillNameParam(c);
  const skill = await requireSkillByName(c, skillName);

  if (body.name && body.name.trim() !== skill.name) {
    await assertSkillNameAvailable(c, body.name, skill.id);
  }

  try {
    const updatedSkill = await updateSkillByName(
      c.env.DB,
      c.get("access").space.id,
      skillName,
      body,
    );
    return c.json({
      skill: updatedSkill ? formatSkill(updatedSkill) : null,
    });
  } catch (error) {
    rethrowSkillMutationError(error);
  }
}

async function updateSkillByIdHandler(c: SkillsContext) {
  const body = await validateJson(c, updateSkillSchema);
  const skillId = getSkillIdParam(c);
  const skill = await requireSkillById(c, skillId);

  if (body.name && body.name.trim() !== skill.name) {
    await assertSkillNameAvailable(c, body.name, skill.id);
  }

  try {
    const updatedSkill = await updateSkill(
      c.env.DB,
      c.get("access").space.id,
      skillId,
      body,
    );
    return c.json({
      skill: updatedSkill ? formatSkill(updatedSkill) : null,
    });
  } catch (error) {
    rethrowSkillMutationError(error);
  }
}

async function patchSkillByNameHandler(c: SkillsContext) {
  const body = await validateJson(c, patchSkillSchema);
  const skillName = getSkillNameParam(c);
  const skill = await requireSkillByName(c, skillName);
  const enabled = body.enabled !== undefined ? body.enabled : skill.enabled;

  await updateSkillEnabledByName(
    c.env.DB,
    c.get("access").space.id,
    skillName,
    enabled,
  );
  return c.json({ success: true, enabled });
}

async function patchSkillByIdHandler(c: SkillsContext) {
  const body = await validateJson(c, patchSkillSchema);
  const skill = await requireSkillById(c, getSkillIdParam(c));
  const enabled = body.enabled !== undefined ? body.enabled : skill.enabled;

  await updateSkillEnabled(c.env.DB, skill.id, enabled);
  return c.json({ success: true, enabled });
}

async function deleteSkillByNameHandler(c: SkillsContext) {
  const skillName = getSkillNameParam(c);
  await requireSkillByName(c, skillName);
  await deleteSkillByName(
    c.env.DB,
    c.get("access").space.id,
    skillName,
  );
  return c.json({ success: true });
}

async function deleteSkillByIdHandler(c: SkillsContext) {
  const skill = await requireSkillById(c, getSkillIdParam(c));
  await deleteSkillByName(
    c.env.DB,
    c.get("access").space.id,
    skill.name,
  );
  return c.json({ success: true });
}

export function registerSkillCrudRoutes(skills: SkillsRouter) {
  skills
    .get(
      "/spaces/:spaceId/skills",
      spaceAccess(),
      listSkillsHandler,
    )
    .post(
      "/spaces/:spaceId/skills",
      spaceAccess(),
      createSkillHandler,
    )
    .get(
      "/spaces/:spaceId/skills/id/:skillId",
      spaceAccess(),
      getSkillByIdHandler,
    )
    .put(
      "/spaces/:spaceId/skills/id/:skillId",
      spaceAccess(),
      updateSkillByIdHandler,
    )
    .patch(
      "/spaces/:spaceId/skills/id/:skillId",
      spaceAccess(),
      patchSkillByIdHandler,
    )
    .delete(
      "/spaces/:spaceId/skills/id/:skillId",
      spaceAccess(),
      deleteSkillByIdHandler,
    )
    .get(
      "/spaces/:spaceId/skills/:skillName",
      spaceAccess(),
      getSkillByNameHandler,
    )
    .put(
      "/spaces/:spaceId/skills/:skillName",
      spaceAccess(),
      updateSkillByNameHandler,
    )
    .patch(
      "/spaces/:spaceId/skills/:skillName",
      spaceAccess(),
      patchSkillByNameHandler,
    )
    .delete(
      "/spaces/:spaceId/skills/:skillName",
      spaceAccess(),
      deleteSkillByNameHandler,
    );
}
