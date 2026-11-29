import { afterEach, beforeEach, expect, test } from "bun:test";
import { Firestore } from "@google-cloud/firestore";

const documents = new Map<string, Record<string, unknown>>();
const originalCollection = Firestore.prototype.collection;

beforeEach(() => {
  documents.clear();
  Firestore.prototype.collection = function (_name: string) {
    return {
      doc: (id: string) => ({
        path: `fixture/${id}`,
        get: async () => ({
          exists: documents.has(id),
          id,
          data: () => documents.get(id),
        }),
        set: async (data: Record<string, unknown>) => {
          documents.set(id, data);
        },
        delete: async () => {
          documents.delete(id);
        },
      }),
    } as unknown as ReturnType<typeof originalCollection>;
  } as typeof Firestore.prototype.collection;
});

afterEach(() => {
  Firestore.prototype.collection = originalCollection;
});

const { createFirestoreKvStore } = await import("../firestore-kv-store.ts");

test("Firestore uses the shared codec and preserves provider document fields", async () => {
  const kv = createFirestoreKvStore({
    projectId: "fixture-project",
    collectionName: "fixture",
  });
  const expiration = Math.floor(Date.now() / 1000) + 3600;
  const pending = kv.put(
    "fixture",
    new TextEncoder().encode('{"ok":true}').buffer,
    { expiration, expirationTtl: 999, metadata: { source: "fixture" } },
  );

  // Firestore continues to await serialization before opening the client.
  expect(documents.has("fixture")).toBe(false);
  await pending;
  const saved = documents.get("fixture");
  expect(saved?.value).toBe('{"ok":true}');
  expect(saved?.metadata).toEqual({ source: "fixture" });
  expect(saved?.expiration).toBe(expiration);
  expect(saved?.createdAt).toBeInstanceOf(Date);

  const ttlBefore = Math.floor(Date.now() / 1000);
  await kv.put("ttl", "value", { expirationTtl: 60 });
  const ttlExpiration = documents.get("ttl")?.expiration as number;
  expect(ttlExpiration).toBeGreaterThanOrEqual(ttlBefore + 60);
  expect(ttlExpiration).toBeLessThanOrEqual(
    Math.floor(Date.now() / 1000) + 60,
  );

  expect(await kv.get<string>("fixture", "text")).toBe('{"ok":true}');
  expect(await kv.get<{ ok: boolean }>("fixture", "json")).toEqual({
    ok: true,
  });
  const arrayBuffer = await kv.get<ArrayBuffer>("fixture", "arrayBuffer");
  if (!arrayBuffer) throw new Error("expected Firestore array buffer value");
  expect([...new Uint8Array(arrayBuffer)]).toEqual([
    ...new TextEncoder().encode('{"ok":true}'),
  ]);
  const stream = await kv.get<ReadableStream<Uint8Array>>(
    "fixture",
    "stream",
  );
  expect(new TextDecoder().decode(await new Response(stream).arrayBuffer()))
    .toBe('{"ok":true}');
  expect(await kv.getWithMetadata<{ ok: boolean }>("fixture", "json")).toEqual({
    value: { ok: true },
    metadata: { source: "fixture" },
    cacheStatus: null,
  });

  await kv.put("empty", "");
  expect((await kv.get<string>("empty", "text")) === "").toBe(true);
  documents.set("expired", { value: "stale", expiration: 1, metadata: { old: "yes" } });
  expect(await kv.get("expired", "text")).toBeNull();
  expect(await kv.getWithMetadata("expired", "text")).toEqual({
    value: null,
    metadata: null,
    cacheStatus: null,
  });
});
