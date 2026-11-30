import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { webApp } from "../../../../web.ts";
import type { Env } from "../../../../shared/types/index.ts";
import { openSqliteSqlDatabase } from "../../../../node-platform/bindings/sql/persistent-d1.ts";
import { runPendingMigrations } from "../../../../platform/migrations/runtime-migrations.ts";

const INTERNAL_SECRET = "fixture-internal-secret";
const catalogPath = "/internal/featured-app-catalog";
const catalogStatusPath = "/api/internal/v1/featured-apps/status";

function operatorEnv(db: unknown, override = false): Env {
  return {
    DB: db,
    TAKOS_INTERNAL_API_SECRET: INTERNAL_SECRET,
    ...(override ? { TAKOS_FEATURED_APP_CATALOG_JSON: "[]" } : {}),
    PLATFORM: {
      source: "node",
      bindings: {},
      config: { adminDomain: "takos.test", environment: "development" },
      services: { assets: {} },
    },
  } as unknown as Env;
}

function request(
  path: string,
  method: "GET" | "POST" | "PUT" | "DELETE",
  authorized: boolean,
  body?: string,
): Request {
  return new Request(`https://takos.test${path}`, {
    method,
    headers: {
      ...(authorized ? { "X-Takos-Internal-Secret": INTERNAL_SECRET } : {}),
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body } : {}),
  });
}

test("internal operator route methods and mount order remain stable", () => {
  const routes = webApp.routes.map(({ method, path }) => ({ method, path }));
  const index = routes.findIndex(
    ({ method, path }) =>
      method === "POST" && path === "/internal/scheduled",
  );
  expect(index).toBeGreaterThan(0);
  expect(routes.slice(index, index + 5)).toEqual([
    { method: "POST", path: "/internal/scheduled" },
    { method: "PUT", path: catalogPath },
    { method: "DELETE", path: catalogPath },
    { method: "GET", path: catalogStatusPath },
    { method: "ALL", path: "/api/*" },
  ]);
});

test("internal operator routes deny before reading the database", async () => {
  let dbReads = 0;
  const env = operatorEnv({
    prepare() {
      dbReads += 1;
      throw new Error("unexpected database read");
    },
  });
  for (const [path, method] of [
    ["/internal/scheduled", "POST"],
    [catalogPath, "PUT"],
    [catalogPath, "DELETE"],
    [catalogStatusPath, "GET"],
  ] as const) {
    const response = await webApp.request(request(path, method, false), undefined, env);
    expect(response.status).toBe(403);
    expect(response.headers.get("Content-Type")).toContain("application/json");
    expect(response.headers.get("X-Frame-Options")).toBe("DENY");
    expect(await response.json()).toEqual({
      error: { code: "FORBIDDEN", message: "forbidden" },
    });
  }
  expect(dbReads).toBe(0);
});

test("catalog override and malformed JSON keep their existing responses", async () => {
  const absentDb = {
    prepare() {
      throw new Error("unexpected database read");
    },
  };
  const overrideEnv = operatorEnv(absentDb, true);
  const put = await webApp.request(request(catalogPath, "PUT", true, "[]"), undefined, overrideEnv);
  expect(put.status).toBe(409);
  expect(await put.json()).toEqual({
    error: {
      code: "CONFLICT",
      message: "TAKOS_FEATURED_APP_CATALOG_JSON or TAKOS_FEATURED_APP_REPOSITORIES_JSON is configured; env overrides DB-operator-provided coverage app catalog. Remove the env override before saving DB catalog.",
    },
  });
  const del = await webApp.request(request(catalogPath, "DELETE", true), undefined, overrideEnv);
  expect(del.status).toBe(409);
  expect(await del.json()).toEqual({
    error: {
      code: "CONFLICT",
      message: "TAKOS_FEATURED_APP_CATALOG_JSON or TAKOS_FEATURED_APP_REPOSITORIES_JSON is configured; env overrides DB-operator-provided coverage app catalog. Remove the env override before clearing DB catalog.",
    },
  });
  const invalid = await webApp.request(request(catalogPath, "PUT", true, "{}"), undefined, operatorEnv(absentDb));
  expect(invalid.status).toBe(400);
  expect(await invalid.json()).toEqual({
    error: {
      code: "BAD_REQUEST",
      message: "Expected a JSON array, or an object with entries/repositories array",
    },
  });
});

test("scheduled HTTP route retains its no-job success response", async () => {
  const response = await webApp.request(
    request("/internal/scheduled?cron=unmatched", "POST", true),
    undefined,
    operatorEnv(null),
  );
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ status: "ok", cron: "unmatched" });
});

test("scheduled HTTP route retains its per-job failure response", async () => {
  const response = await webApp.request(
    request("/internal/scheduled?cron=0%20*%20*%20*%20*", "POST", true),
    undefined,
    operatorEnv({
      prepare() {
        throw new Error("fixture scheduled database failure");
      },
    }),
  );
  expect(response.status).toBe(500);
  const body = (await response.json()) as {
    status: string;
    cron: string;
    errors: Array<{ job: string; error: string }>;
  };
  expect(body.status).toBe("error");
  expect(body.cron).toBe("0 * * * *");
  expect(body.errors.length).toBeGreaterThan(0);
  expect(body.errors.every(({ job, error }) => job && error)).toBe(true);
});

test("catalog database errors still reach the parent Web error handler", async () => {
  let dbReads = 0;
  const env = operatorEnv({
    prepare() {
      dbReads += 1;
      throw new Error("fixture catalog database failure");
    },
  });
  const response = await webApp.request(
    request(catalogPath, "PUT", true, "[]"),
    undefined,
    env,
  );
  expect(response.status).toBe(500);
  expect(dbReads).toBeGreaterThan(0);
  const body = (await response.json()) as {
    error: { code: string; message: string; details: { error_id: string } };
  };
  expect(body.error.code).toBe("INTERNAL_ERROR");
  expect(body.error.message).toBe("An unexpected error occurred. Please try again later.");
  expect(body.error.details.error_id).toMatch(/^[0-9a-f]{8}$/);
});

test("catalog save, status, and clear use an independent local SQLite database", async () => {
  const directory = await mkdtemp(join(tmpdir(), "takos-catalog-operator-"));
  const db = await openSqliteSqlDatabase(join(directory, "control.sqlite"));
  try {
    expect((await runPendingMigrations(db, { budgetMs: 120_000 })).state).toBe("ready");
    const env = operatorEnv(db);
    const put = await webApp.request(request(catalogPath, "PUT", true, "[]"), undefined, env);
    expect(put.status).toBe(200);
    expect(await put.json()).toEqual({ entries: [] });
    const get = await webApp.request(request(catalogStatusPath, "GET", true), undefined, env);
    expect(get.status).toBe(200);
    const status = (await get.json()) as { catalog: { source: string } };
    expect(status.catalog.source).toBe("disabled");
    const del = await webApp.request(request(catalogPath, "DELETE", true), undefined, env);
    expect(del.status).toBe(200);
    expect(await del.json()).toEqual({ status: "ok" });
  } finally {
    db.close();
    await rm(directory, { recursive: true, force: true });
  }
}, 120_000);
