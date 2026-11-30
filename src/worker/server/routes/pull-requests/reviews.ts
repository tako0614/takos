import { Hono } from "hono";
import { z } from "zod";
import type { ReviewStatus } from "../../../shared/types/index.ts";
import { generateId } from "../../../shared/utils/index.ts";
import type { AuthenticatedRouteEnv } from "../route-auth.ts";
import { AppError, BadRequestError } from "@takos/worker-platform-utils/errors";
import { zValidator } from "../zod-validator.ts";
import { checkRepoAccess } from "../../../application/services/source/repos.ts";
import { getDb } from "../../../infra/db/index.ts";
import { and, asc, eq } from "drizzle-orm";
import { prReviews, pullRequests } from "../../../infra/db/schema.ts";
import {
  AiReviewError,
  runAiReview,
} from "../../../application/services/pull-requests/ai-review.ts";
import { createNotification } from "../../../application/services/notifications/service.ts";

import {
  buildUserLiteMap,
  toAiCommentDto,
  toAiReviewDto,
  toReviewDto,
} from "./dto.ts";
import { logError, logWarn } from "../../../shared/utils/logger.ts";
import { InternalError, NotFoundError } from "@takos/worker-platform-utils/errors";

export default new Hono<AuthenticatedRouteEnv>()
  .post(
    "/repos/:repoId/pulls/:prNumber/reviews",
    zValidator(
      "json",
      z.object({
        status: z.enum(["approved", "changes_requested", "commented"]),
        body: z.string().optional(),
      }),
    ),
    async (c) => {
      const user = c.get("user");
      const repoId = c.req.param("repoId");
      const prNumber = parseInt(c.req.param("prNumber"));
      const body = c.req.valid("json");

      const repoAccess = await checkRepoAccess(c.env, repoId, user.id);
      if (!repoAccess) {
        throw new NotFoundError("Repository");
      }

      const db = getDb(c.env.DB);
      const pullRequest = await db.select()
        .from(pullRequests)
        .where(
          and(
            eq(pullRequests.repoId, repoId),
            eq(pullRequests.number, prNumber),
          ),
        )
        .get();

      if (!pullRequest) {
        throw new NotFoundError("Pull request");
      }

      const validStatuses: ReviewStatus[] = [
        "approved",
        "changes_requested",
        "commented",
      ];
      if (!body.status || !validStatuses.includes(body.status)) {
        throw new BadRequestError("Invalid review status");
      }

      const id = generateId();
      const reviewerType = "user";
      const timestamp = new Date().toISOString();

      const review = await db.insert(prReviews).values({
        id,
        prId: pullRequest.id,
        reviewerType,
        reviewerId: user.id,
        status: body.status,
        body: body.body || null,
        analysis: null,
        createdAt: timestamp,
      }).returning().get();

      // Notify PR author
      try {
        if (
          pullRequest.authorType === "user" && pullRequest.authorId &&
          pullRequest.authorId !== user.id
        ) {
          await createNotification(c.env, {
            userId: pullRequest.authorId,
            spaceId: repoAccess.repo.space_id,
            type: "pr.comment",
            title: `Review on PR #${prNumber}: ${pullRequest.title}`,
            body: body.body
              ? body.body.slice(0, 200)
              : `Status: ${body.status}`,
            data: {
              repo_id: repoId,
              repo_name: repoAccess.repo.name,
              pr_number: prNumber,
              pr_title: pullRequest.title,
              review_status: body.status,
              reviewer_id: user.id,
            },
          });
        }
      } catch (err) {
        logWarn("Failed to create PR review notification", {
          module: "notifications",
          error: err instanceof Error ? err.message : String(err),
        });
      }

      const userMap = await buildUserLiteMap(db, [user.id]);
      return c.json({ review: toReviewDto(review, userMap) }, 201);
    },
  )
  .get("/repos/:repoId/pulls/:prNumber/reviews", async (c) => {
    const user = c.get("user");
    const repoId = c.req.param("repoId");
    const prNumber = parseInt(c.req.param("prNumber"));

    const repoAccess = await checkRepoAccess(
      c.env,
      repoId,
      user?.id,
      { allowPublicRead: true },
    );
    if (!repoAccess) {
      throw new NotFoundError("Repository");
    }

    const db = getDb(c.env.DB);
    const pullRequest = await db.select()
      .from(pullRequests)
      .where(
        and(eq(pullRequests.repoId, repoId), eq(pullRequests.number, prNumber)),
      )
      .get();

    if (!pullRequest) {
      throw new NotFoundError("Pull request");
    }

    const reviews = await db.select()
      .from(prReviews)
      .where(eq(prReviews.prId, pullRequest.id))
      .orderBy(asc(prReviews.createdAt))
      .all();

    const userIds = reviews
      .filter(
        (review): review is typeof review & { reviewerId: string } =>
          review.reviewerType === "user" && review.reviewerId !== null,
      )
      .map((review) => review.reviewerId);
    const userMap = await buildUserLiteMap(db, userIds);

    return c.json({
      reviews: reviews.map((review) => toReviewDto(review, userMap)),
    });
  })
  .post("/repos/:repoId/pulls/:prNumber/ai-review", async (c) => {
    const user = c.get("user");
    const repoId = c.req.param("repoId");
    const prNumber = parseInt(c.req.param("prNumber"));

    const repoAccess = await checkRepoAccess(c.env, repoId, user.id);
    if (!repoAccess) {
      throw new NotFoundError("Repository");
    }

    const db = getDb(c.env.DB);
    const pullRequest = await db.select()
      .from(pullRequests)
      .where(
        and(eq(pullRequests.repoId, repoId), eq(pullRequests.number, prNumber)),
      )
      .get();

    if (!pullRequest) {
      throw new NotFoundError("Pull request");
    }

    try {
      const result = await runAiReview({
        env: c.env,
        userId: user.id,
        repoId,
        pullRequest,
        spaceId: repoAccess.repo.space_id,
      });

      return c.json({
        review: toAiReviewDto(result.review),
        comments: result.comments.map((comment) => toAiCommentDto(comment)),
        model: result.model,
        backend: result.backend,
      }, 201);
    } catch (err) {
      if (err instanceof AiReviewError || err instanceof AppError) {
        throw err;
      }
      logError("AI review failed", err, { module: "reviews" });
      throw new InternalError("AI review failed");
    }
  });
