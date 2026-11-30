import { test } from "bun:test";
import { assertEquals } from "@takos/test/assert";

import { createApiRouter } from "../../api.ts";
import spaces from "../index.ts";

test("the API mounts the workspace routers in their declared order", () => {
  const noop = async (_c: unknown, next: () => Promise<void>) => {
    await next();
  };

  const router = createApiRouter({
    requireAuth: noop as never,
    optionalAuth: noop as never,
  });

  const handlers = new Set(spaces.routes.map((route) => route.handler));
  const mounted = router.routes.filter((route) => handlers.has(route.handler));
  assertEquals(
    mounted.map((route) => [route.method, route.path]),
    spaces.routes.map((route) => [
      route.method,
      route.path === "/" ? "/spaces" : `/spaces${route.path}`,
    ]),
  );

  const signatures = mounted.map((route) => `${route.method} ${route.path}`);
  assertEquals(signatures.includes("GET /spaces/:spaceId/tools"), true);
  assertEquals(
    signatures.includes("GET /spaces/:spaceId/tools/:toolName"),
    true,
  );
});
