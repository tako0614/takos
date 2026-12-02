import { Hono } from "hono";
import { z } from "zod";
import type { PublicThreadSharePasswordChallenge } from "../../../../contracts/public/rpc-types.ts";
import type { Env } from "../../../shared/types/index.ts";
import { zValidator } from "../zod-validator.ts";
import { readPublicThreadShare } from "../../../application/services/threads/thread-shares.ts";
import { InMemoryRateLimiter } from "../../../shared/utils/rate-limiter.ts";
import {
  AuthenticationError,
  AuthorizationError,
  NotFoundError,
  RateLimitError,
} from "@takos/worker-platform-utils/errors";

type Variables = Record<string, never>;

// Per-token rate limiter for password verification attempts.
// 5 attempts per minute per share token to prevent brute-force password guessing.
const sharePasswordRateLimiter = new InMemoryRateLimiter({
  maxRequests: 5,
  windowMs: 60_000,
  message: "Too many password attempts. Please try again later.",
});

function passwordChallenge() {
  return {
    ...new AuthenticationError("Password required").toResponse(),
    requires_password: true,
  } satisfies PublicThreadSharePasswordChallenge;
}

export default new Hono<{ Bindings: Env; Variables: Variables }>()
  // GET /api/public/thread-shares/:token
  // Returns 401 with requires_password when share is password-protected.
  .get("/thread-shares/:token", async (c) => {
    const token = c.req.param("token");

    const result = await readPublicThreadShare({
      db: c.env.DB,
      token,
      password: null,
    });
    if ("error" in result) {
      if (result.error === "password_required") {
        return c.json(passwordChallenge(), 401);
      }
      throw new NotFoundError();
    }

    return c.json(result);
  })
  // POST /api/public/thread-shares/:token/access
  // Body: { password }
  .post(
    "/thread-shares/:token/access",
    zValidator(
      "json",
      z.object({
        password: z.string().optional(),
      }),
    ),
    async (c) => {
      const token = c.req.param("token");
      const body = c.req.valid("json");

      // Rate-limit password attempts per share token to prevent brute-force guessing.
      const rateLimitKey = `share-password:${token}`;
      const rateLimitInfo = sharePasswordRateLimiter.check(rateLimitKey);
      if (rateLimitInfo.remaining <= 0) {
        const retryAfter = Math.ceil((rateLimitInfo.reset - Date.now()) / 1000);
        c.header("Retry-After", String(retryAfter));
        throw new RateLimitError("Rate limit exceeded", retryAfter);
      }
      sharePasswordRateLimiter.hit(rateLimitKey);

      const result = await readPublicThreadShare({
        db: c.env.DB,
        token,
        password: body.password || null,
      });
      if ("error" in result) {
        if (result.error === "password_required") {
          return c.json(passwordChallenge(), 401);
        }
        if (result.error === "forbidden") {
          throw new AuthorizationError("Invalid password");
        }
        throw new NotFoundError();
      }

      return c.json(result);
    },
  );
