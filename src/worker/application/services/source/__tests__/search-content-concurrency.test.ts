import { test } from "bun:test";
import { createClient } from "@libsql/client";
import { assertEquals } from "@takos/test/assert";
import { drizzle } from "drizzle-orm/libsql";
import type { ObjectStoreBinding } from "../../../../shared/types/bindings.ts";
import type { SqlDatabaseLike } from "../../../../infra/db/index.ts";
import { searchContent } from "../search.ts";

/**
 * Guards the bounded-concurrency batching of searchContent. The old loop issued
 * one sequential R2 GET per candidate (up to 100 round-trips end-to-end on a
 * single user-facing request). The batched version must read with bounded
 * concurrency while preserving result order and the `limit` cap.
 */

function fileRow(i: number) {
  return {
    id: `f${i}`,
    accountId: "space_1",
    path: `f${i}.ts`,
    kind: "source",
    mimeType: "text/plain",
    size: 100,
    sha256: null,
    origin: "user",
    createdAt: "2026-01-01",
    updatedAt: "2026-01-01",
  };
}

function dbWith(rows: unknown[]): SqlDatabaseLike {
  const chain = {
    from: () => chain,
    where: () => chain,
    orderBy: () => chain,
    limit: () => chain,
    all: async () => rows,
  };
  return {
    select: () => chain,
    insert: () => ({ values: () => ({ run: async () => ({}) }) }),
    update: () => ({ set: () => ({ where: async () => ({}) }) }),
    delete: () => ({ where: async () => ({}) }),
    prepare: () => ({}),
  } as unknown as SqlDatabaseLike;
}

test("searchContent reads with bounded concurrency, preserving order and limit", async () => {
  const rows = Array.from({ length: 25 }, (_, i) => fileRow(i));

  let active = 0;
  let maxActive = 0;
  const storage = {
    get: async (key: string) => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 2));
      active--;
      const id = key.split("/").pop() ?? "";
      return { text: async () => `hello match in ${id}` };
    },
  } as unknown as ObjectStoreBinding;

  const results = await searchContent(
    dbWith(rows),
    storage,
    "space_1",
    "match",
    undefined,
    20,
  );

  // limit respected, order preserved (updatedAt-desc order = insertion order).
  assertEquals(results.length, 20);
  assertEquals(results[0].file.id, "f0");
  assertEquals(results[19].file.id, "f19");
  // Parallelised (old code was strictly sequential => maxActive 1) but capped.
  assertEquals(maxActive > 1, true);
  assertEquals(maxActive <= 10, true);
});

test("searchContent reads only the 100 latest eligible workspace files", async () => {
  const client = createClient({ url: ":memory:" });
  try {
    await client.executeMultiple(`
      CREATE TABLE files (
        id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        path TEXT NOT NULL,
        sha256 TEXT,
        mime_type TEXT,
        size INTEGER NOT NULL,
        origin TEXT NOT NULL,
        kind TEXT NOT NULL,
        visibility TEXT NOT NULL DEFAULT 'private',
        indexed_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);

    const kinds = ["source", "config", "doc"] as const;
    const eligible = Array.from({ length: 101 }, (_, index) => ({
      ...fileRow(index),
      kind: kinds[index % kinds.length]!,
      updatedAt: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
    }));
    const newer = "2026-01-02T00:00:00.000Z";
    const excluded = [
      { ...fileRow(101), accountId: "space_2", updatedAt: newer },
      { ...fileRow(102), origin: "system", updatedAt: newer },
      { ...fileRow(103), path: "asset.png", kind: "asset", updatedAt: newer },
    ];
    await client.batch([...eligible, ...excluded].map((file) => ({
      sql: `INSERT INTO files
        (id, account_id, path, mime_type, size, origin, kind, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        file.id, file.accountId, file.path, file.mimeType, file.size,
        file.origin, file.kind, file.createdAt, file.updatedAt,
      ],
    })));

    const reads: string[] = [];
    const storage = {
      get: async (key: string) => {
        reads.push(key);
        return { text: async () => "matching content" };
      },
    } as unknown as ObjectStoreBinding;
    const db = drizzle(client) as unknown as SqlDatabaseLike;
    const results = await searchContent(db, storage, "space_1", "matching", undefined, 101);
    const expected = eligible.slice(1).reverse().map((file) => file.id);

    assertEquals(reads, expected.map((id) => `spaces/space_1/files/${id}`));
    assertEquals(results.map((result) => result.file.id), expected);
  } finally {
    client.close();
  }
});
