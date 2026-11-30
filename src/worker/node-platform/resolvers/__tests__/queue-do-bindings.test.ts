import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectMiniflareBindings } from "../../../local-platform/miniflare-binding-projection.ts";
import { isConsumableQueue } from "../../bindings/queue/runtime.ts";
import {
  disposeRedisClient,
  setRedisClientFactoryForTests,
} from "../../bindings/redis-client.ts";
import { resolveDurableObject } from "../durable-object-resolver.ts";
import { resolveQueue } from "../queue-resolver.ts";
import { resolveRoutingStore } from "../routing-resolver.ts";

const overrides = [
  "AWS_SQS_RUN_QUEUE_URL",
  "AWS_SQS_INDEX_QUEUE_URL",
  "GCP_PUBSUB_RUN_TOPIC",
  "GCP_PUBSUB_INDEX_TOPIC",
  "REDIS_URL",
  "TAKOS_DISABLE_REDIS_EXTERNALS",
];
const env = new Map<string, string | undefined>();
let dataDir: string;

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "takos-queue-do-resolvers-"));
  for (const name of overrides) {
    env.set(name, process.env[name]);
    delete process.env[name];
  }
});

afterEach(async () => {
  await disposeRedisClient();
  setRedisClientFactoryForTests(null);
  for (const [name, value] of env) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  env.clear();
  await rm(dataDir, { recursive: true, force: true });
});

test("Node queue fallbacks preserve FIFO records, delay options, and attempts", async () => {
  const memory = await resolveQueue<string>("INDEX", null, null);
  if (!isConsumableQueue(memory)) throw new Error("missing receive()");
  expect(memory.queueName).toBe("takos-index-jobs");
  await memory.send("immediate", { delaySeconds: 3 });
  const batchRecord = { body: "batch", delaySeconds: 1 };
  await memory.sendBatch([batchRecord]);
  expect(await memory.receive()).toEqual({ body: "immediate", options: { delaySeconds: 3 } });
  expect(await memory.receive()).toEqual(batchRecord);
  expect(await memory.receive()).toBeNull();

  const path = join(dataDir, "queues", "run-queue.json");
  await mkdir(join(dataDir, "queues"));
  await writeFile(path, JSON.stringify({ messages: [{ body: "existing", attempts: 2 }] }));
  const persistent = await resolveQueue<string>("RUN", null, dataDir);
  if (!isConsumableQueue(persistent)) throw new Error("missing receive()");
  expect(persistent.queueName).toBe("takos-runs");
  expect(await persistent.receive()).toEqual({ body: "existing", attempts: 2 });
  await persistent.send("stored", { delaySeconds: 5 });
  const reopened = await resolveQueue<string>("RUN", null, dataDir);
  if (!isConsumableQueue(reopened)) throw new Error("missing receive()");
  expect(await reopened.receive()).toEqual({ body: "stored", options: { delaySeconds: 5 } });
  expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ messages: [] });
});

test("Node generic Durable Object fallbacks preserve stub identity and persisted registry IDs", async () => {
  const memory = resolveDurableObject("routing", null, null);
  const memoryStub = memory.getByName!("local");
  expect(memory.get(memory.idFromName("local"))).toBe(memoryStub);
  expect(memory.getByName!("other")).not.toBe(memoryStub);

  const redis = resolveDurableObject("routing", "redis://fixture.invalid:6380", null);
  const redisStub = redis.getByName!("local");
  expect(redis.get(redis.idFromName("local"))).toBe(redisStub);
  expect(await (await redisStub.fetch("https://fixture.invalid/")).json()).toEqual({
    ok: true,
    durableObject: "local",
  });

  const dir = join(dataDir, "durable-objects");
  const path = join(dir, "routing.json");
  await mkdir(dir);
  await writeFile(path, JSON.stringify({ ids: ["existing"] }));
  const disk = resolveDurableObject("routing", null, dataDir);
  const diskStub = disk.getByName!("new");
  expect(await (await diskStub.fetch("https://fixture.invalid/")).json()).toEqual({
    ok: true,
    durableObject: "new",
  });
  for (let attempt = 0; attempt < 200; attempt++) {
    const state = await readFile(path, "utf8");
    if (state.endsWith("\n")) {
      expect(JSON.parse(state)).toEqual({ ids: ["existing", "new"] });
      expect(disk.get(disk.idFromName("new"))).toBe(diskStub);
      return;
    }
    await Bun.sleep(10);
  }
  throw new Error("Durable Object registry did not persist its new ID");
});

test("Node and tenant Redis queues share routing's client, preserve key prefixes, and dispose per URL", async () => {
  const lists = new Map<string, string[]>();
  const routing = new Map<string, string>();
  const connections: string[] = [];
  const closes: string[] = [];
  setRedisClientFactoryForTests((({ url }: { url: string }) => ({
    async connect() {
      connections.push(url);
      return this;
    },
    async close() {
      closes.push(url);
    },
    async lRange(key: string) {
      return [...(lists.get(key) ?? [])];
    },
    async rPush(key: string, value: string) {
      const entries = lists.get(key) ?? [];
      lists.set(key, entries);
      return entries.push(value);
    },
    async lPop(key: string) {
      return lists.get(key)?.shift() ?? null;
    },
    async get(key: string) {
      return routing.get(key) ?? null;
    },
    async eval(_script: string, { keys: [key], arguments: [raw] }: {
      keys: string[];
      arguments: string[];
    }) {
      const version = (JSON.parse(routing.get(key) ?? "{}").version ?? 0) + 1;
      const stored = JSON.stringify({ ...JSON.parse(raw), version });
      routing.set(key, stored);
      return stored;
    },
  })) as unknown as typeof import("redis").createClient);

  const first = "redis://fixture.invalid:6380";
  const second = "redis://fixture.invalid:6381";
  const queue = await resolveQueue<string>("RUN", first, null);
  if (!isConsumableQueue(queue)) throw new Error("missing receive()");
  const routes = resolveRoutingStore(first, null);
  await queue.send("delayed", { delaySeconds: 7 });
  const record = { body: "delayed", options: { delaySeconds: 7 } };
  expect(lists.get("takos:local:queue:takos-runs")).toEqual([JSON.stringify(record)]);
  expect(await queue.receive()).toEqual(record);

  process.env.REDIS_URL = first;
  const projection = await projectMiniflareBindings({
    bindingsSnapshot: [
      { type: "queue", name: "JOBS", queue_name: "tenant-jobs", queue_backend: "redis" },
    ],
    envVars: {},
    deployment: {
      id: "tenant-demo", serviceId: "tenant-demo", routeRef: "tenant-demo",
      artifactRef: "tenant-demo-v1", bundleR2Key: "bundle.js", wasmR2Key: null,
      runtimeConfigSnapshotJson: "{}", bindingsSnapshotEncrypted: null,
      envVarsSnapshotEncrypted: null,
    },
    options: { db: {} as never },
    workerPersistRoot: false,
    disposableBindings: [],
    resolveExternalFetcher() { throw new Error("unexpected external fetcher"); },
    getRegistryFetcher() { throw new Error("unexpected registry fetcher"); },
  });
  const tenantQueue = projection.queueConsumers[0]?.adapter;
  if (!tenantQueue?.receive) throw new Error("missing tenant Redis queue");
  await tenantQueue.send("tenant", { delaySeconds: 3 });
  expect(lists.get("takos:local:queue:tenant-jobs")).toEqual([
    JSON.stringify({ body: "tenant", options: { delaySeconds: 3 } }),
  ]);
  expect(await tenantQueue.receive()).toMatchObject({ body: "tenant" });

  const target = {
    type: "deployments" as const,
    deployments: [{ routeRef: "worker", weight: 100, status: "active" as const }],
  };
  expect((await routes.putRecord(" Tenant.Example ", target, 100)).version).toBe(1);
  expect(await routes.deleteRecord("tenant.example", 50, 200)).toEqual({
    hostname: "tenant.example",
    target: null,
    version: 2,
    updatedAt: 200,
    tombstoneUntil: 250,
  });
  expect(routing.has("takos:local:routing:tenant.example")).toBe(true);
  expect(connections).toEqual([first]);
  await resolveRoutingStore(second, null).getRecord("tenant.example");
  await disposeRedisClient();
  expect(connections).toEqual([first, second]);
  expect(closes).toEqual([first, second]);
});
