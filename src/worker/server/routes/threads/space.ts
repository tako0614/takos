import type { Hono } from "hono";
import type { ThreadCreateRequest } from "takos-api-contract/shared/types";
import { z } from "zod";
import { BadRequestError } from "@takos/worker-platform-utils/errors";
import type { Env, ThreadStatus } from "../../../shared/types/index.ts";
import type { BaseVariables } from "../route-auth.ts";
import { routeAuthDeps } from "../route-auth.ts";
import { parsePagination } from "../../../shared/utils/index.ts";
import { zValidator } from "../zod-validator.ts";
import {
  createThread,
  listThreads,
} from "../../../application/services/threads/thread-service.ts";
import { searchSpaceThreads } from "../../../application/services/threads/thread-search.ts";

type ThreadsRouter = Hono<{ Bindings: Env; Variables: BaseVariables }>;

const threadListQuerySchema = z.object({
  status: z.string().optional(),
});

const threadSearchQuerySchema = z.object({
  q: z.string().optional(),
  type: z.string().optional(),
  limit: z.string().optional(),
  offset: z.string().optional(),
});

const threadCreateSchema = z.object({
  title: z.string().optional(),
  locale: z.enum(["ja", "en"]).optional(),
}) satisfies z.ZodType<ThreadCreateRequest>;

export function registerThreadSpaceRoutes(app: ThreadsRouter) {
  app.get(
    "/spaces/:spaceId/threads",
    zValidator("query", threadListQuerySchema),
    async (c) => {
      const user = c.get("user");
      const spaceId = c.req.param("spaceId");
      const { status: statusQuery } = c.req.valid("query");
      const status = statusQuery as ThreadStatus | undefined;

      const access = await routeAuthDeps.requireSpaceAccess(
        c,
        spaceId,
        user.id,
      );
      const threads = await listThreads(
        c.env.DB,
        access.space.id,
        {
          status,
        },
      );

      return c.json({ threads });
    },
  );

  app.get(
    "/spaces/:spaceId/threads/search",
    zValidator("query", threadSearchQuerySchema),
    async (c) => {
      const user = c.get("user");
      const spaceId = c.req.param("spaceId");
      const query = c.req.valid("query");
      const q = (query.q || "").trim();
      const type = (query.type || "all").toLowerCase();
      const { limit, offset } = parsePagination(query, { maxLimit: 100 });

      if (!q) {
        throw new BadRequestError("q is required");
      }

      const access = await routeAuthDeps.requireSpaceAccess(
        c,
        spaceId,
        user.id,
      );

      return c.json(
        await searchSpaceThreads({
          env: c.env,
          spaceId: access.space.id,
          query: q,
          type,
          limit,
          offset,
        }),
      );
    },
  );

  // SECURITY: No per-route rate limit on thread creation. An authenticated
  // Workspace Principal can create unbounded threads, each consuming DB row
  // writes and downstream space-quota state. Mitigation relies on the
  // operator-tier limiter (CDN / WAF) plus the per-space quota enforced
  // deeper in createThread. See SECURITY.md "Per-route rate limiting".
  app.post(
    "/spaces/:spaceId/threads",
    zValidator("json", threadCreateSchema),
    async (c) => {
      const user = c.get("user");
      const spaceId = c.req.param("spaceId");
      const body = c.req.valid("json");

      const access = await routeAuthDeps.requireSpaceAccess(
        c,
        spaceId,
        user.id,
        "Workspace not found",
      );

      const thread = await createThread(
        c.env.DB,
        access.space.id,
        body,
      );
      return c.json({ thread }, 201);
    },
  );
}
