import { test } from "bun:test";
import { assertEquals } from "@takos/test/assert";

import { normalizePostgresMigrationSql } from "../d1-sql-rewrite.ts";
import {
  splitSqlStatements,
  stripLeadingSqlComments,
} from "../../../../platform/migrations/sql-statements.ts";

test("normalizePostgresMigrationSql preserves delimiters after index statements", () => {
  const normalized = normalizePostgresMigrationSql(
    "0001_baseline.sql",
    `
CREATE TABLE "demo" (
  "id" TEXT NOT NULL PRIMARY KEY
);

CREATE INDEX "demo_first_idx" ON "demo"("id");

CREATE UNIQUE INDEX "demo_second_idx" ON "demo"("id");
`,
  );

  const statements = splitSqlStatements(normalized)
    .map((statement) => stripLeadingSqlComments(statement))
    .filter(Boolean);

  assertEquals(statements, [
    'CREATE TABLE "demo" (\n  "id" TEXT NOT NULL PRIMARY KEY\n)',
    'CREATE INDEX IF NOT EXISTS "demo_first_idx" ON "demo"("id")',
    'CREATE UNIQUE INDEX IF NOT EXISTS "demo_second_idx" ON "demo"("id")',
  ]);
});

test("normalizePostgresMigrationSql drops sqlite trigger bodies", () => {
  const normalized = normalizePostgresMigrationSql(
    "0011_services_schema_cutover.sql",
    `
CREATE TABLE IF NOT EXISTS "services" (
  "id" TEXT PRIMARY KEY NOT NULL
);

CREATE TRIGGER IF NOT EXISTS "trg_services_mirror_insert_to_workers"
AFTER INSERT ON "services"
BEGIN
  INSERT INTO "workers" ("id") VALUES (NEW."id");
END;

CREATE INDEX IF NOT EXISTS "idx_services_id" ON "services"("id");
`,
  );

  const statements = splitSqlStatements(normalized)
    .map((statement) => stripLeadingSqlComments(statement))
    .filter(Boolean);

  assertEquals(statements, [
    'CREATE TABLE IF NOT EXISTS "services" (\n  "id" TEXT PRIMARY KEY NOT NULL\n)',
    'CREATE INDEX IF NOT EXISTS "idx_services_id" ON "services"("id")',
  ]);
});

test("normalizePostgresMigrationSql cascades legacy worker mirror drops", () => {
  const normalized = normalizePostgresMigrationSql(
    "0033_drop_legacy_worker_mirrors.sql",
    "",
  );

  const statements = splitSqlStatements(normalized)
    .map((statement) => stripLeadingSqlComments(statement))
    .filter(Boolean);

  assertEquals(statements.slice(-3), [
    'DROP TABLE IF EXISTS "worker_bindings" CASCADE',
    'DROP TABLE IF EXISTS "worker_common_env_links" CASCADE',
    'DROP TABLE IF EXISTS "workers" CASCADE',
  ]);
});

test("normalizePostgresMigrationSql rewrites sqlite json helper migrations", () => {
  for (
    const fileName of [
      "0036_group_inventory_unification.sql",
      "0037_resource_capability_cleanup.sql",
      "0038_group_provider_cleanup.sql",
      "0062_group_deployment_snapshot_build_sources_v2.sql",
    ]
  ) {
    const normalized = normalizePostgresMigrationSql(fileName, "");

    assertEquals(normalized.includes("json_extract"), false);
    assertEquals(normalized.includes("json_set"), false);
    assertEquals(normalized.includes("json_valid"), false);
    assertEquals(normalized.includes("json_each"), false);
    assertEquals(normalized.includes("json_group_array"), false);
    assertEquals(normalized.includes("json_object("), false);
  }
});

test("normalizePostgresMigrationSql skips sqlite table-rebuild repair", () => {
  assertEquals(
    normalizePostgresMigrationSql(
      "0055_repair_service_fk_rename_artifacts.sql",
      "DROP TABLE example;",
    ),
    "",
  );
});
