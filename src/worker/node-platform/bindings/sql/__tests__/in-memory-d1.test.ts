import { test } from "bun:test";
import { deleteEnv, getEnv, setEnv } from "@takos/worker-platform-utils/runtime-env";
import { assertEquals, assertThrows } from "@takos/test/assert";
import { createInMemorySqlDatabase } from "../in-memory-d1.ts";

test("createInMemorySqlDatabase refuses to construct in a production environment", () => {
  const originalEnvironment = getEnv("ENVIRONMENT");
  const originalVitest = getEnv("VITEST");
  // Clear test signals so the production guard is reachable.
  deleteEnv("VITEST");
  setEnv("ENVIRONMENT", "production");
  try {
    assertThrows(
      () => createInMemorySqlDatabase(),
      Error,
      "in-memory SQL database refused",
    );
  } finally {
    if (originalEnvironment === undefined) deleteEnv("ENVIRONMENT");
    else setEnv("ENVIRONMENT", originalEnvironment);
    if (originalVitest !== undefined) setEnv("VITEST", originalVitest);
  }
});

test("createInMemorySqlDatabase is allowed (non-production) and is a no-op stub", async () => {
  const originalEnvironment = getEnv("ENVIRONMENT");
  setEnv("ENVIRONMENT", "development");
  try {
    const db = createInMemorySqlDatabase();
    const result = await db.prepare("INSERT INTO t VALUES (1)").run();
    // Honest no-op: write reports no durable change and reads return empty.
    assertEquals(result.meta.changed_db, false);
    assertEquals(result.results, []);
    const read = await db.prepare("SELECT * FROM t").all();
    assertEquals(read.results, []);
  } finally {
    if (originalEnvironment === undefined) deleteEnv("ENVIRONMENT");
    else setEnv("ENVIRONMENT", originalEnvironment);
  }
});
