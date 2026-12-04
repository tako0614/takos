import type { ToolHandler } from "../tool-definitions.ts";
import { bindToolFamily } from "./define-tools.ts";
import {
  createSkill,
  deleteSkillByName,
  formatSkill,
  getSkill,
  getSkillByName,
  listSkills,
  updateSkill,
  updateSkillEnabled,
} from "../../services/skills/index.ts";

export {
  SKILL_LIST,
  SKILL_GET,
  SKILL_CREATE,
  SKILL_UPDATE,
  SKILL_TOGGLE,
  SKILL_DELETE,
} from "./define-tools.ts";

export const skillListHandler: ToolHandler = async (_args, context) => {
  const skills = await listSkills(context.db, context.spaceId);
  return JSON.stringify(
    {
      skills,
      count: skills.length,
    },
    null,
    2,
  );
};

export const skillGetHandler: ToolHandler = async (args, context) => {
  const skillId = String(args.skill_id || "").trim();
  if (!skillId) {
    throw new Error("skill_id is required");
  }

  const skill = await getSkill(context.db, context.spaceId, skillId);
  if (!skill) {
    throw new Error(`Skill not found: ${skillId}`);
  }

  return JSON.stringify(
    {
      skill: formatSkill(skill),
    },
    null,
    2,
  );
};

export const skillCreateHandler: ToolHandler = async (args, context) => {
  const name = String(args.name || "").trim();
  const instructions = String(args.instructions || "").trim();

  if (!name) {
    throw new Error("name is required");
  }
  if (!instructions) {
    throw new Error("instructions is required");
  }

  const existing = await getSkillByName(context.db, context.spaceId, name);
  if (existing) {
    throw new Error(`Skill already exists: ${name}`);
  }

  const skill = await createSkill(context.db, context.spaceId, {
    name,
    description: args.description as string | undefined,
    instructions,
    triggers: Array.isArray(args.triggers)
      ? args.triggers.map((trigger) => String(trigger))
      : undefined,
    metadata: args.metadata as Record<string, unknown> | undefined,
  });

  return JSON.stringify(
    {
      skill: skill ? formatSkill(skill) : null,
    },
    null,
    2,
  );
};

export const skillUpdateHandler: ToolHandler = async (args, context) => {
  const skillId = String(args.skill_id || "").trim();
  if (!skillId) {
    throw new Error("skill_id is required");
  }

  const updateInput = {
    name: args.name as string | undefined,
    description: args.description as string | undefined,
    instructions: args.instructions as string | undefined,
    triggers: Array.isArray(args.triggers)
      ? args.triggers.map((trigger) => String(trigger))
      : undefined,
    metadata: args.metadata as Record<string, unknown> | undefined,
    enabled: args.enabled as boolean | undefined,
  };
  const updated = await updateSkill(
    context.db,
    context.spaceId,
    skillId,
    updateInput,
  );

  if (!updated) {
    throw new Error(`Skill not found: ${skillId}`);
  }

  return JSON.stringify(
    {
      skill: formatSkill(updated),
    },
    null,
    2,
  );
};

export const skillToggleHandler: ToolHandler = async (args, context) => {
  const skillId = String(args.skill_id || "").trim();
  if (!skillId) {
    throw new Error("skill_id is required");
  }

  const enabled = args.enabled === true;
  const existing = await getSkill(context.db, context.spaceId, skillId);
  if (!existing) {
    throw new Error(`Skill not found: ${skillId}`);
  }
  await updateSkillEnabled(context.db, skillId, enabled);

  return JSON.stringify(
    {
      success: true,
      skill_id: skillId,
      enabled,
    },
    null,
    2,
  );
};

export const skillDeleteHandler: ToolHandler = async (args, context) => {
  const skillId = String(args.skill_id || "").trim();
  if (!skillId) {
    throw new Error("skill_id is required");
  }

  const existing = await getSkill(context.db, context.spaceId, skillId);
  if (!existing) {
    throw new Error(`Skill not found: ${skillId}`);
  }
  await deleteSkillByName(context.db, context.spaceId, existing.name);

  return JSON.stringify(
    {
      success: true,
      skill_id: skillId,
    },
    null,
    2,
  );
};

export const {
  tools: WORKSPACE_SKILL_TOOLS,
  handlers: WORKSPACE_SKILL_HANDLERS,
} = bindToolFamily("space-skills", {
  SKILL_LIST: skillListHandler,
  SKILL_GET: skillGetHandler,
  SKILL_CREATE: skillCreateHandler,
  SKILL_UPDATE: skillUpdateHandler,
  SKILL_TOGGLE: skillToggleHandler,
  SKILL_DELETE: skillDeleteHandler,
});
