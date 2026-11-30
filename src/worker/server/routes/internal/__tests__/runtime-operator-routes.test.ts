import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { webApp } from "../../../../web.ts";
import type { Env } from "../../../../shared/types/index.ts";
import { openSqliteSqlDatabase } from "../../../../node-platform/bindings/sql/persistent-d1.ts";
import { runPendingMigrations } from "../../../../platform/migrations/runtime-migrations.ts";

const INTERNAL_SECRET = "fixture-internal-secret";

function operatorEnv(db: unknown): Env {
  return {
    DB: db,
    TAKOS_INTERNAL_API_SECRET: INTERNAL_SECRET,
    PLATFORM: {
      source: "node",
      bindings: {},
      config: { adminDomain: "takos.test", environment: "development" },
      services: { assets: {} },
    },
  } as unknown as Env;
}

function operatorRequest(
  path: string,
  method: "GET" | "POST",
  authorized: boolean,
) {
  return new Request(`https://takos.test${path}`, {
    method,
    headers: authorized
      ? { "X-Takos-Internal-Secret": INTERNAL_SECRET }
      : {},
  });
}

test("runtime operator routes keep their public method, path, and registration order", () => {
  const routes = webApp.routes.map(({ method, path }) => ({ method, path }));
  const statusIndex = routes.findIndex(
    ({ method, path }) =>
      method === "GET" && path === "/internal/runtime/status",
  );
  expect(statusIndex).toBeGreaterThan(0);
  expect(routes.slice(statusIndex, statusIndex + 3)).toEqual([
    { method: "GET", path: "/internal/runtime/status" },
    { method: "POST", path: "/internal/runtime/migrate" },
    { method: "POST", path: "/internal/scheduled" },
  ]);
});

test("runtime operator routes deny unauthenticated requests before reading schema", async () => {
  let dbReads = 0;
  const env = operatorEnv({
    prepare() {
      dbReads += 1;
      throw new Error("unexpected schema read");
    },
  });
  for (const [path, method] of [
    ["/internal/runtime/status", "GET"],
    ["/internal/runtime/migrate", "POST"],
  ] as const) {
    const response = await webApp.request(
      operatorRequest(path, method, false),
      undefined,
      env,
    );
    expect(response.status).toBe(403);
    expect(response.headers.get("X-Frame-Options")).toBe("DENY");
    expect(await response.json()).toEqual({
      error: { code: "FORBIDDEN", message: "forbidden" },
    });
  }
  expect(dbReads).toBe(0);
});

test("authorized runtime status preserves failed-schema fallback", async () => {
  const env = operatorEnv({
    prepare() {
      throw new Error("fixture schema read failed");
    },
  });
  const response = await webApp.request(
    operatorRequest("/internal/runtime/status", "GET", true),
    undefined,
    env,
  );
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    status: "failed",
    capabilities: { vectorSearch: "disabled", agentContainers: "disabled" },
    schema: {
      state: "failed",
      total: 0,
      applied: 0,
      pending: [],
      ledgerTable: "unknown",
      error: "fixture schema read failed",
    },
  });
});

test("authorized migration failures reach the Web error handler", async () => {
  let dbReads = 0;
  const env = operatorEnv({
    prepare() {
      dbReads += 1;
      throw new Error("fixture migration failure");
    },
  });
  const response = await webApp.request(
    operatorRequest("/internal/runtime/migrate", "POST", true),
    undefined,
    env,
  );
  expect(response.status).toBe(500);
  const body = (await response.json()) as {
    error: { code: string; message: string };
  };
  expect(dbReads).toBeGreaterThan(0);
  expect(body.error.code).toBe("INTERNAL_ERROR");
  expect(body.error.message).toBe(
    "An unexpected error occurred. Please try again later.",
  );
});

test("authorized migration retries against an independent local SQLite database", async () => {
  const directory = await mkdtemp(join(tmpdir(), "takos-runtime-operator-"));
  const db = await openSqliteSqlDatabase(join(directory, "control.sqlite"));
  try {
    const initial = await runPendingMigrations(db, { budgetMs: 120_000 });
    expect(initial.state).toBe("ready");
    const response = await webApp.request(
      operatorRequest("/internal/runtime/migrate", "POST", true),
      undefined,
      operatorEnv(db),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      schema: { state: string; applied: number; total: number };
    };
    expect(body.schema.state).toBe("ready");
    expect(body.schema.applied).toBe(body.schema.total);
  } finally {
    db.close();
    await rm(directory, { recursive: true, force: true });
  }
});
