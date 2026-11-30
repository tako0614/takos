import { spaceAccess } from "../route-auth.ts";
import {
  getManagedSkillCatalogEntry,
  listManagedSkillsCatalog,
  listSkillContext,
} from "../../../application/services/source/skills.ts";
import {
  getSkillIdParam,
  type SkillsContext,
  type SkillsRouter,
} from "./context.ts";
import { NotFoundError } from "@takos/worker-platform-utils/errors";

function getSkillLocaleInput(c: SkillsContext) {
  return {
    preferredLocale: c.req.query("locale"),
    acceptLanguage: c.req.header("accept-language") ?? null,
  };
}

async function skillContextHandler(c: SkillsContext) {
  const { space } = c.get("access");
  const catalog = await listSkillContext(
    c.env.DB,
    space.id,
    getSkillLocaleInput(c),
  );
  return c.json({
    locale: catalog.locale,
    available_skills: catalog.available_skills,
    count: catalog.available_skills.length,
    context: catalog.available_skills,
  });
}

async function listManagedSkillsHandler(c: SkillsContext) {
  const { space } = c.get("access");
  return c.json(
    await listManagedSkillsCatalog(
      c.env.DB,
      space.id,
      getSkillLocaleInput(c),
    ),
  );
}

async function getManagedSkillHandler(c: SkillsContext) {
  const { space } = c.get("access");
  const skill = await getManagedSkillCatalogEntry(
    c.env.DB,
    space.id,
    getSkillIdParam(c),
    getSkillLocaleInput(c),
  );
  if (!skill) {
    throw new NotFoundError("Managed skill");
  }
  return c.json({ skill });
}

export function registerSkillCatalogRoutes(skills: SkillsRouter) {
  skills
    .get(
      "/spaces/:spaceId/managed-skills",
      spaceAccess(),
      listManagedSkillsHandler,
    )
    .get(
      "/spaces/:spaceId/managed-skills/:skillId",
      spaceAccess(),
      getManagedSkillHandler,
    )
    .get(
      "/spaces/:spaceId/skills-context",
      spaceAccess(),
      skillContextHandler,
    );
}
