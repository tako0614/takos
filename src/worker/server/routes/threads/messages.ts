import type { Hono as HonoType } from "hono";
import type { ThreadMessageCreateRequest } from "takos-api-contract/shared/types";
import { z } from "zod";
import {
  BadRequestError,
  InternalError,
} from "@takos/worker-platform-utils/errors";
import type { Env } from "../../../shared/types/index.ts";
import type {
  ThreadHistoryQuery,
  ThreadTimelineQuery,
} from "../../../shared/types/thread-history.ts";
import type { BaseVariables } from "../route-auth.ts";
import { parsePagination } from "../../../shared/utils/index.ts";
import { logError } from "../../../shared/utils/logger.ts";
import { zValidator } from "../zod-validator.ts";
import {
  checkThreadAccess,
  createMessage,
} from "../../../application/services/threads/thread-service.ts";
import { searchThreadMessages } from "../../../application/services/threads/thread-search.ts";
import { getThreadTimeline } from "../../../application/services/threads/thread-timeline.ts";
import { getThreadHistory } from "../../../application/services/threads/thread-history.ts";
import { requireThreadAccess } from "./helpers.ts";

type ThreadsRouter = HonoType<{ Bindings: Env; Variables: BaseVariables }>;

const timelineQuerySchema = z.object({
  limit: z.string().optional(),
  offset: z.string().optional(),
});

const historyQuerySchema = z.object({
  limit: z.string().optional(),
  offset: z.string().optional(),
  include_messages: z.string().optional(),
  root_run_id: z.string().optional(),
});

type SameType<Left, Right> =
  (<Value>() => Value extends Left ? 1 : 2) extends
    (<Value>() => Value extends Right ? 1 : 2) ? true : false;
type Assert<Value extends true> = Value;
type _TimelineQuerySchemaMatchesContract = Assert<
  SameType<z.output<typeof timelineQuerySchema>, ThreadTimelineQuery>
>;
type _HistoryQuerySchemaMatchesContract = Assert<
  SameType<z.output<typeof historyQuerySchema>, ThreadHistoryQuery>
>;

const messageSearchQuerySchema = z.object({
  q: z.string().optional(),
  type: z.string().optional(),
  limit: z.string().optional(),
  offset: z.string().optional(),
});

const createMessageSchema = z.object({
  role: z.literal("user"),
  content: z.string().optional(),
  metadata: z.record(z.unknown()).optional(),
}) satisfies z.ZodType<ThreadMessageCreateRequest>;

export function registerThreadMessageRoutes(app: ThreadsRouter) {
  return app.get(
    "/threads/:id/messages",
    zValidator("query", timelineQuerySchema),
    async (c) => {
      const user = c.get("user");
      const threadId = c.req.param("id");
      const { limit, offset } = parsePagination(c.req.valid("query"), {
        limit: 100,
        maxLimit: 200,
      });

      requireThreadAccess(
        await checkThreadAccess(
          c.env.DB,
          threadId,
          user.id,
        ),
      );

      return c.json(
        await getThreadTimeline(
          c.env,
          threadId,
          limit,
          offset,
        ),
      );
    },
  ).get(
    "/threads/:id/history",
    zValidator("query", historyQuerySchema),
    async (c) => {
      const user = c.get("user");
      const threadId = c.req.param("id");
      const {
        include_messages: includeMessagesParam,
        root_run_id: rootRunId,
        ...paginationRaw
      } = c.req.valid("query");
      const { limit, offset } = parsePagination(paginationRaw, {
        limit: 100,
        maxLimit: 200,
      });

      requireThreadAccess(
        await checkThreadAccess(
          c.env.DB,
          threadId,
          user.id,
        ),
      );

      return c.json(
        await getThreadHistory(c.env, threadId, {
          limit,
          offset,
          includeMessages: includeMessagesParam !== "0",
          rootRunId,
        }),
      );
    },
  ).get(
    "/threads/:id/messages/search",
    zValidator("query", messageSearchQuerySchema),
    async (c) => {
      const user = c.get("user");
      const threadId = c.req.param("id");
      const query = c.req.valid("query");
      const q = (query.q || "").trim();
      const type = (query.type || "all").toLowerCase();
      const { limit, offset } = parsePagination(query, { maxLimit: 100 });

      if (!q) {
        throw new BadRequestError("q is required");
      }

      const access = requireThreadAccess(
        await checkThreadAccess(
          c.env.DB,
          threadId,
          user.id,
        ),
      );

      return c.json(
        await searchThreadMessages({
          env: c.env,
          spaceId: access.thread.space_id,
          threadId,
          query: q,
          type,
          limit,
          offset,
        }),
      );
    },
  ).post(
    "/threads/:id/messages",
    zValidator("json", createMessageSchema),
    async (c) => {
      const user = c.get("user");
      const threadId = c.req.param("id");
      const body = c.req.valid("json");
      const access = requireThreadAccess(
        await checkThreadAccess(
          c.env.DB,
          threadId,
          user.id,
        ),
      );
      const content = typeof body.content === "string" ? body.content : "";
      const attachmentCount = Array.isArray(body.metadata?.attachments)
        ? body.metadata.attachments.length
        : 0;

      if (!content && attachmentCount === 0) {
        throw new BadRequestError("Content is required");
      }

      try {
        const message = await createMessage(
          c.env,
          c.env.DB,
          access.thread,
          {
            ...body,
            content,
          },
        );

        return c.json({ message }, 201);
      } catch (err) {
        logError("Failed to create message", err, {
          action: "create_message",
          threadId,
        });
        throw new InternalError("Failed to create message");
      }
    },
  );
}
