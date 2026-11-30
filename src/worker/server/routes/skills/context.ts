import type { Context, Hono } from "hono";
import type { SpaceAccessRouteEnv } from "../route-auth.ts";

export type SkillsContext = Context<SpaceAccessRouteEnv>;
export type SkillsRouter = Hono<SpaceAccessRouteEnv>;

export function getSkillIdParam(c: SkillsContext): string {
  const skillId = c.req.param("skillId");
  if (!skillId) throw new Error("skillId param is required");
  return decodeURIComponent(skillId);
}
