import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveBucket } from "../bucket-resolver.ts";
import { resolveKvStore } from "../kv-resolver.ts";

const cloudVariables = [
  "AWS_DYNAMO_KV_TABLE",
  "AWS_DYNAMO_HOSTNAME_ROUTING_TABLE",
  "GCP_FIRESTORE_KV_COLLECTION",
  "AWS_S3_GIT_OBJECTS_BUCKET",
  "AWS_S3_WORKER_BUNDLES_BUCKET",
  "GCP_GCS_GIT_OBJECTS_BUCKET",
  "GCP_GCS_WORKER_BUNDLES_BUCKET",
];
const savedVariables = new Map<string, string | undefined>();
let dataDir: string;

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "takos-storage-resolvers-"));
  for (const variable of cloudVariables) {
    savedVariables.set(variable, process.env[variable]);
    delete process.env[variable];
  }
});

afterEach(async () => {
  for (const [variable, value] of savedVariables) {
    if (value === undefined) delete process.env[variable];
    else process.env[variable] = value;
  }
  savedVariables.clear();
  await rm(dataDir, { recursive: true, force: true });
});

test("the file-backed KV fallback reads existing hostname-routing state and persists expiration and metadata", async () => {
  const kv = await resolveKvStore(dataDir);
  const file = join(dataDir, "kv", "hostname-routing.json");
  await expect(stat(file)).rejects.toMatchObject({ code: "ENOENT" });
  await mkdir(join(dataDir, "kv"));
  await writeFile(file, JSON.stringify({
    "host:old": { value: "retained", metadata: { region: "local" } },
    "host:expired": { value: "stale", expiration: 1000 },
  }));

  expect(await kv.getWithMetadata("host:old")).toMatchObject({
    value: "retained",
    metadata: { region: "local" },
  });
  expect(await kv.get("host:expired")).toBeNull();
  await kv.put("host:new", '{"enabled":true}', { expirationTtl: 120 });

  const persisted = JSON.parse(await readFile(file, "utf8"));
  expect(persisted).not.toHaveProperty("host:expired");
  expect(persisted["host:new"].expiration).toBeGreaterThan(Date.now());
  const reopened = await resolveKvStore(dataDir);
  expect(await reopened.get<{ enabled: boolean }>("host:new", "json"))
    .toEqual({ enabled: true });
  const page = await reopened.list({ prefix: "host:", limit: 1 });
  expect(page.keys.map(({ name }) => name)).toEqual(["host:new"]);
  expect(page.list_complete).toBe(false);
  expect((await reopened.list({ prefix: "host:", cursor: page.cursor })).keys)
    .toMatchObject([{ name: "host:old", metadata: { region: "local" } }]);
});

test("file-backed buckets reopen legacy data and keep keys in separate namespaces", async () => {
  const objects = await resolveBucket("GIT_OBJECTS", dataDir);
  const bundles = await resolveBucket("WORKER_BUNDLES", dataDir);
  const bucketsDir = join(dataDir, "buckets");
  await expect(stat(bucketsDir)).rejects.toMatchObject({ code: "ENOENT" });
  await mkdir(bucketsDir);
  await writeFile(join(bucketsDir, "git-objects.json"), JSON.stringify({
    "shared-key": {
      key: "shared-key",
      bodyBase64: Buffer.from("old object").toString("base64"),
      uploadedAt: "2026-01-01T00:00:00.000Z",
      customMetadata: { source: "legacy" },
      httpMetadata: { "content-type": "text/plain" },
    },
  }));

  const oldObject = await objects.get("shared-key");
  expect(await oldObject?.text()).toBe("old object");
  expect(oldObject).toMatchObject({
    storageClass: "Standard",
    customMetadata: { source: "legacy" },
  });
  expect(await bundles.get("shared-key")).toBeNull();
  await bundles.put("shared-key", "worker bundle");
  const reopened = await resolveBucket("WORKER_BUNDLES", dataDir);
  expect(await (await reopened.get("shared-key"))?.text()).toBe("worker bundle");
  expect(await (await objects.get("shared-key"))?.text()).toBe("old object");
  expect((await stat(join(bucketsDir, "worker-bundles.json"))).isFile()).toBe(true);
});

test("in-memory storage fallbacks are isolated per resolution", async () => {
  const kv = await resolveKvStore(null);
  await kv.put("route", "local");
  expect(await kv.get<string>("route")).toBe("local");
  expect(await (await resolveKvStore(null)).get("route")).toBeNull();

  const bucket = await resolveBucket("GIT_OBJECTS", null);
  await bucket.put("object", "data");
  expect(await (await bucket.get("object"))?.text()).toBe("data");
  expect(await (await resolveBucket("GIT_OBJECTS", null)).get("object")).toBeNull();
});
