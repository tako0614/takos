import { test } from "bun:test";
import { assertEquals } from "@takos/test/assert";
import { createClient } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";
import * as schema from "../../../../infra/db/schema.ts";
import type { Env } from "../../../../shared/types/index.ts";
import { cleanupPendingSnapshots } from "../snapshot-cleanup.ts";

test("pending snapshot cleanup asks only for failure capability and selects expired rows", async () => {
  const client = createClient({ url: ":memory:" });
  try {
    await client.executeMultiple(`
      CREATE TABLE snapshots (
        id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      INSERT INTO snapshots (id, account_id, status, created_at) VALUES
        ('old-pending', 'space-a', 'pending', '2026-11-29T11:00:00.000Z'),
        ('old-failed', 'space-a', 'failed', '2026-11-29T11:10:00.000Z'),
        ('at-cutoff', 'space-a', 'pending', '2026-11-29T11:30:00.000Z'),
        ('old-complete', 'space-a', 'complete', '2026-11-29T11:00:00.000Z'),
        ('other-space', 'space-b', 'pending', '2026-11-29T11:00:00.000Z');
    `);
    const env = { DB: drizzle(client, { schema }) } as unknown as Env;
    const failed: string[] = [];
    const count = await cleanupPendingSnapshots(
      { async failSnapshot(id: string) { failed.push(id); } },
      env,
      "space-a",
      30,
      { now: () => Date.parse("2026-11-29T12:00:00.000Z") },
    );

    assertEquals(count, 2);
    assertEquals(failed.sort(), ["old-failed", "old-pending"]);
  } finally {
    client.close();
  }
});
