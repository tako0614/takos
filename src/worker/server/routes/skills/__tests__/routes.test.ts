import { expect, test } from "bun:test";
import { createClient } from "@libsql/client";
import { Hono } from "hono";
import { resolve } from "node:path";
import { ensureServerMigrations } from "../../../../node-platform/bindings/sql/d1-migrations.ts";
import {
  createPreparedStatement,
  createSequentialBatch,
} from "../../../../node-platform/bindings/sql/d1-prepared-statement.ts";
import type { SqlDatabaseBinding } from "../../../../shared/types/bindings.ts";
import type { Env, User } from "../../../../shared/types/index.ts";
import { webApp } from "../../../../web.ts";
import { createApiRouter, type ApiVariables } from "../../api.ts";
import { isAppError } from "../../route-auth.ts";
import skills from "../routes.ts";

const owner = "fixture_skills_owner";
const otherOwner = "fixture_skills_other_owner";
const now = "2026-11-06T00:00:00.000Z";
const workspace = "/spaces/:spaceId";
const expectedRoutes = [
  ["GET", `${workspace}/skills`],
  ["POST", `${workspace}/skills`],
  ["GET", `${workspace}/skills/id/:skillId`],
  ["PUT", `${workspace}/skills/id/:skillId`],
  ["PATCH", `${workspace}/skills/id/:skillId`],
  ["DELETE", `${workspace}/skills/id/:skillId`],
  ["GET", `${workspace}/skills/:skillName`],
  ["PUT", `${workspace}/skills/:skillName`],
  ["PATCH", `${workspace}/skills/:skillName`],
  ["DELETE", `${workspace}/skills/:skillName`],
  ["GET", `${workspace}/managed-skills`],
  ["GET", `${workspace}/managed-skills/:skillId`],
  ["GET", `${workspace}/skills-context`],
];

type TestEnv = { Bindings: Env; Variables: ApiVariables };
type ApiAuth = Parameters<typeof createApiRouter>[0]["requireAuth"];
const fixtureAuth: ApiAuth = async (c, next) => {
  const id = c.req.header("X-Fixture-Principal");
  if (id) {
    c.set("user", {
      id, email: `${id}@example.test`, name: id, username: id, bio: null,
      picture: null, trust_tier: "normal", setup_completed: true,
      created_at: now, updated_at: now,
    } satisfies User);
  }
  await next();
};

function createApi() {
  return createApiRouter({ requireAuth: fixtureAuth, optionalAuth: fixtureAuth });
}

test("the skills router, API and Web preserve method, path and handler registration order", () => {
  // Each endpoint registers a workspace access check followed by its handler.
  const records = expectedRoutes.flatMap((entry) => [entry, entry]);
  const extract = (router: { routes: Array<{ method: string; path: string }> }) =>
    router.routes.map(({ method, path }) => [method, path.replace(/^\/api/, "")])
      .filter(([, path]) => /^\/spaces\/:spaceId\/(?:managed-skills|skills)/.test(path));
  expect(extract(skills)).toEqual(records);
  expect(extract(createApi())).toEqual(records);
  expect(extract(webApp)).toEqual(records);
});

test("the Web API requires authentication before looking up a skills workspace", async () => {
  const database = { prepare() { throw new Error("unexpected database access"); } };
  const environment = {
    DB: database,
    ENVIRONMENT: "development",
    PLATFORM: {
      source: "node",
      bindings: {},
      config: { adminDomain: "takos.test", environment: "development" },
      services: { assets: {}, notifications: {}, sql: { binding: database } },
    },
  } as unknown as Env;
  const response = await webApp.request(
    `https://takos.test/api/spaces/${owner}/skills`,
    undefined,
    environment,
  );
  expect(response.status).toBe(401);
  expect(response.headers.get("X-Frame-Options")).toBe("DENY");
});

function mountSkills(composed: boolean) {
  const app = new Hono<TestEnv>();
  app.onError((error, c) => {
    if (isAppError(error)) {
      return c.json(error.toResponse(), error.statusCode as 400 | 401 | 404 | 409 | 422);
    }
    throw error;
  });
  if (composed) {
    app.route("/api", createApi());
  } else {
    app.use("*", fixtureAuth);
    app.route("/api", skills);
  }
  return app;
}

test("direct and composed skills routes preserve workspace scoping, CRUD DTOs and locale-aware catalog responses", async () => {
  const url = "file::memory:?cache=shared";
  const anchor = createClient({ url });
  const client = createClient({ url });
  try {
    await ensureServerMigrations(
      client,
      resolve(import.meta.dir, "../../../../../../db/migrations-control/migrations"),
    );
    const db = {
      prepare: (sql: string) => createPreparedStatement(client, sql),
      batch: createSequentialBatch((statement) => statement.run()),
    } as SqlDatabaseBinding;
    for (const id of [owner, otherOwner]) {
      await db.prepare(`INSERT INTO accounts
        (id, type, status, name, slug, created_at, updated_at)
        VALUES (?, 'user', 'active', ?, ?, ?, ?)`)
        .bind(id, id, id, now, now).run();
      await db.prepare(`INSERT INTO account_memberships
        (id, account_id, member_id, role, status, created_at, updated_at)
        VALUES (?, ?, ?, 'owner', 'active', ?, ?)`)
        .bind(`membership_${id}`, id, id, now, now).run();
    }
    const base = `/api/spaces/${owner}`;
    const environment = { DB: db } as Env;

    for (const composed of [false, true]) {
      const app = mountSkills(composed);
      const request = (suffix: string, method = "GET", body?: unknown, principal = owner) =>
        app.request(`${base}${suffix}`, {
          method,
          headers: {
            "Accept-Language": "en",
            "Content-Type": "application/json",
            "X-Fixture-Principal": principal,
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }, environment);

      expect((await request("/skills", "GET", undefined, "")).status).toBe(401);
      expect((await request("/skills", "GET", undefined, otherOwner)).status).toBe(404);
      expect((await request("/skills", "POST", { name: "empty" })).status).toBe(400);
      const draft = { name: "Test skill", instructions: "Test instructions", triggers: ["test"] };
      const created = await request("/skills", "POST", draft);
      expect(created.status).toBe(201);
      const { skill } = await created.json() as { skill: { id: string } };
      expect(skill).toMatchObject({ ...draft, source: "custom", editable: true, enabled: true });

      expect((await request("/skills", "POST", draft)).status).toBe(409);
      const byName = "/skills/Test%20skill";
      const byId = `/skills/id/${skill.id}`;
      expect(await (await request(byName)).json()).toEqual({ skill });
      expect(await (await request(byId)).json()).toEqual({ skill });
      expect(await (await request("/skills")).json()).toEqual({ skills: [skill] });

      const catalogResponse = await request("/managed-skills?locale=ja");
      expect(catalogResponse.status).toBe(200);
      expect(await catalogResponse.json()).toMatchObject({ locale: "ja" });
      expect((await request("/managed-skills/research-brief")).status).toBe(200);
      expect((await request("/managed-skills/missing-skill")).status).toBe(404);
      const context = await (await request("/skills-context?locale=ja")).json() as {
        locale: string; available_skills: Array<{ id: string }>; count: number; context: unknown;
      };
      expect(context.locale).toBe("ja");
      expect(context.count).toBe(context.available_skills.length);
      expect(context.context).toEqual(context.available_skills);
      expect(context.available_skills.some(({ id }) => id === skill.id)).toBe(true);

      expect(await (await request(byId, "PATCH", { enabled: false })).json())
        .toEqual({ success: true, enabled: false });
      expect(await (await request(byName, "PUT", { name: "Renamed skill" })).json())
        .toMatchObject({ skill: { id: skill.id, name: "Renamed skill", enabled: false } });
      expect(await (await request(byId, "DELETE")).json()).toEqual({ success: true });
      expect((await request(byId)).status).toBe(404);
    }
  } finally {
    client.close();
    anchor.close();
  }
});
