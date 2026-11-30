import { expect, test } from "bun:test";
import {
  AI_USER_LITE,
  toAiCommentDto,
  toAiReviewDto,
  toReviewDto,
} from "../dto.ts";

const createdAt = new Date("2026-11-30T00:00:00.000Z");

test("AI review records become the existing public review and comment JSON", () => {
  const review = toAiReviewDto({
    id: "review-a",
    prId: "pr-a",
    reviewerType: "ai",
    reviewerId: null,
    status: "approved",
    body: "Looks good",
    analysis: "model output",
    createdAt,
  });
  const comment = toAiCommentDto({
    id: "comment-a",
    prId: "pr-a",
    authorType: "ai",
    authorId: null,
    content: "Please check this line",
    filePath: "src/app.ts",
    lineNumber: 7,
    createdAt,
  });

  expect(review).toEqual({
    id: "review-a",
    pr_id: "pr-a",
    reviewer_type: "ai",
    reviewer_id: null,
    status: "approved",
    body: "Looks good",
    analysis: "model output",
    created_at: "2026-11-30T00:00:00.000Z",
    author: AI_USER_LITE,
  });
  expect(comment).toEqual({
    id: "comment-a",
    pr_id: "pr-a",
    author_type: "ai",
    author_id: null,
    body: "Please check this line",
    path: "src/app.ts",
    line: 7,
    created_at: "2026-11-30T00:00:00.000Z",
    author: AI_USER_LITE,
  });
});

test("AI creation keeps its fallback while stored review listings keep theirs", () => {
  const row = {
    id: "review-b",
    prId: "pr-a",
    reviewerType: "legacy-unknown",
    reviewerId: null,
    status: "legacy-unknown",
    body: null,
    analysis: null,
    createdAt: "2026-11-30T00:00:00.000Z",
  };
  expect(toAiReviewDto(row)).toMatchObject({
    reviewer_type: "ai",
    status: "commented",
    author: AI_USER_LITE,
  });
  expect(toReviewDto(row, new Map())).toMatchObject({
    reviewer_type: "user",
    status: "commented",
    author: { id: "unknown", name: "Unknown" },
  });
  expect(toAiCommentDto({
    id: "comment-b",
    prId: "pr-a",
    authorType: "legacy-unknown",
    authorId: null,
    content: "legacy",
    filePath: null,
    lineNumber: null,
    createdAt,
  }).author_type).toBe("ai");
});
